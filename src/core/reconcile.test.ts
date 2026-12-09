import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normDate, normPhone } from "./normalize.ts";
import { reconcile } from "./reconcile.ts";
import { ApiError, withRetry } from "./retry.ts";
import type { CrmContact, PmsApplication } from "./types.ts";

describe("normPhone", () => {
  it.each([
    ["(714) 555-0142", "+17145550142"],
    ["714.555.0142", "+17145550142"],
    ["+1 714 555 0142", "+17145550142"],
    ["1-714-555-0142", "+17145550142"],
    ["714-555-0142 x12", "+17145550142"],
    ["+44 20 7946 0958", "+442079460958"],
    ["555-0142", "?5550142"],
    ["", ""],
  ])("%s → %s", (input, out) => expect(normPhone(input)).toBe(out));
});

describe("normDate", () => {
  it("reads HubSpot's midnight-UTC epoch and ISO forms", () => {
    expect(normDate(String(Date.UTC(2027, 0, 15)))).toBe("2027-01-15");
    expect(normDate("2027-01-15T00:00:00.000Z")).toBe("2027-01-15");
    expect(normDate(null)).toBe("");
  });
});

const baseApp: PmsApplication = {
  id: "A-1",
  firstName: "Maya",
  lastName: "Chen",
  email: "maya@example.com",
  phone: "(714) 555-0142",
  propertyId: "p",
  unit: "1",
  status: "screening",
  moveInDate: "2027-01-15",
  updatedAt: 1,
};
const contact = (props: Record<string, string>): CrmContact => ({
  id: "1",
  updatedAt: 1,
  archived: false,
  properties: {
    email: "maya@example.com",
    firstname: "Maya",
    lastname: "Chen",
    phone: "+17145550142",
    rental_status: "screening",
    desired_move_in: "2027-01-15",
    property_interest: "p#1",
    lifecyclestage: "lead",
    ...props,
  },
});
const base = { firstName: "maya", lastName: "chen", phone: "+17145550142" };

describe("reconcile (three-way)", () => {
  it("in sync → nothing to do", () => {
    const r = reconcile(baseApp, contact({}), base);
    expect(r.crmPatch).toEqual({});
    expect(r.pmsPatch).toEqual({});
    expect(r.conflicts).toEqual([]);
  });

  it("only PMS changed → CRM patch with the raw PMS value", () => {
    const r = reconcile({ ...baseApp, lastName: " Chen-Lopez " }, contact({}), base);
    expect(r.crmPatch).toEqual({ lastname: "Chen-Lopez" });
    expect(r.nextBaseline.lastName).toBe("chen-lopez");
  });

  it("only CRM changed → PMS patch", () => {
    const r = reconcile(baseApp, contact({ firstname: "Mia" }), base);
    expect(r.pmsPatch).toEqual({ firstName: "Mia" });
  });

  it("both changed differently → conflict, baseline kept", () => {
    const r = reconcile({ ...baseApp, firstName: "May" }, contact({ firstname: "Mia" }), base);
    expect(r.conflicts).toEqual([{ field: "firstName", base: "maya", pms: "May", crm: "Mia" }]);
    expect(r.nextBaseline.firstName).toBe("maya");
    expect(r.crmPatch).toEqual({});
    expect(r.pmsPatch).toEqual({});
  });

  it("both changed to the same value → agreement, no write", () => {
    const r = reconcile({ ...baseApp, firstName: "Mia" }, contact({ firstname: "MIA" }), base);
    expect(r.conflicts).toEqual([]);
    expect(r.nextBaseline.firstName).toBe("mia");
  });

  it("move-in date compares by day, whatever the CRM format", () => {
    const r = reconcile(baseApp, contact({ desired_move_in: String(Date.UTC(2027, 0, 15)) }), base);
    expect(r.crmPatch).toEqual({});
  });

  it("clears the CRM move-in date when the PMS has none", () => {
    const r = reconcile({ ...baseApp, moveInDate: null }, contact({}), base);
    expect(r.crmPatch).toEqual({ desired_move_in: "" });
  });

  it("an unknown CRM lifecycle stage (e.g. 'other') is moved onto the known ladder", () => {
    const r = reconcile(baseApp, contact({ lifecyclestage: "other" }), base);
    expect(r.crmPatch.lifecyclestage).toBe("lead");
  });
});

// ---- properties ----
const name = fc.constantFrom("Maya", "maya ", "Mia", "Chen", "Lopez", "");
const phone = fc.constantFrom("(714) 555-0142", "+17145550142", "949-555-0199", "", "call me");
const side = fc.record({ firstName: name, lastName: name, phone });

describe("reconcile properties", () => {
  it("applying the patches makes both sides agree on every non-conflicted, non-rejected field", () => {
    fc.assert(
      fc.property(side, side, fc.option(side, { nil: null }), (p, c, b) => {
        const app = { ...baseApp, ...p };
        const ct = contact({ firstname: c.firstName, lastname: c.lastName, phone: c.phone });
        const baseline = b && {
          firstName: b.firstName.trim().toLowerCase(),
          lastName: b.lastName.trim().toLowerCase(),
          phone: normPhone(b.phone),
        };
        const r = reconcile(app, ct, baseline);
        const app2 = { ...app, ...r.pmsPatch };
        const ct2 = { ...ct, properties: { ...ct.properties, ...r.crmPatch } };
        const again = reconcile(app2, ct2, r.nextBaseline);
        const skipped = new Set([...r.conflicts.map((x) => x.field), ...r.rejected.map((x) => x.field)]);
        // Idempotent: the second pass writes nothing.
        expect(Object.keys(again.pmsPatch)).toEqual([]);
        expect(Object.keys(again.crmPatch).filter((k) => !["firstname", "lastname", "phone"].includes(k))).toEqual([]);
        for (const f of ["firstName", "lastName", "phone"] as const) {
          if (!skipped.has(f)) expect(again.conflicts.find((x) => x.field === f)).toBeUndefined();
        }
      }),
      { numRuns: 400 },
    );
  });

  it("never writes to the side that holds the value that changed", () => {
    fc.assert(
      fc.property(side, side, (p, c) => {
        const app = { ...baseApp, ...p };
        const ct = contact({ firstname: c.firstName, lastname: c.lastName, phone: c.phone });
        // Baseline = current CRM ⇒ only the PMS can have changed ⇒ no PMS writes.
        const baseline = { firstName: c.firstName.trim().toLowerCase(), lastName: c.lastName.trim().toLowerCase(), phone: normPhone(c.phone) };
        const r = reconcile(app, ct, baseline);
        expect(r.pmsPatch).toEqual({});
        expect(r.conflicts).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });
});

describe("withRetry", () => {
  const opts = (sleeps: number[]) => ({
    maxAttempts: 4,
    baseDelayMs: 100,
    maxDelayMs: 300,
    sleep: async (ms: number) => void sleeps.push(ms),
    random: () => 1,
  });

  it("backs off exponentially with a cap on 5xx", async () => {
    const sleeps: number[] = [];
    let n = 0;
    const out = await withRetry(async () => {
      if (++n < 4) throw new ApiError(503, "down");
      return "ok";
    }, opts(sleeps));
    expect(out).toBe("ok");
    expect(sleeps).toEqual([100, 200, 300]);
  });

  it("gives up after maxAttempts and rethrows the last error", async () => {
    const sleeps: number[] = [];
    await expect(withRetry(async () => { throw new ApiError(500, "still down"); }, opts(sleeps))).rejects.toThrow("still down");
    expect(sleeps).toHaveLength(3);
  });

  it("does not retry 4xx or non-API errors", async () => {
    const sleeps: number[] = [];
    await expect(withRetry(async () => { throw new ApiError(422, "bad"); }, opts(sleeps))).rejects.toThrow("bad");
    await expect(withRetry(async () => { throw new TypeError("bug"); }, opts(sleeps))).rejects.toThrow("bug");
    expect(sleeps).toEqual([]);
  });
});
