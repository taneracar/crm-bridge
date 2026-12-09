import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CRM_PROP, NORMALISE, TWO_WAY_FIELDS, deriveLifecycle, lifecycleRank } from "./mapping.ts";
import { app, harness, writes } from "../test/harness.ts";
import type { AppStatus } from "./types.ts";

// Random interleavings of people editing both systems, rate limits and sync
// runs. After the edits stop and the bridge runs twice more, every record
// without an open conflict or review must agree on both sides, and one more
// run must write nothing.

type Action =
  | { t: "pms"; i: number; field: "firstName" | "lastName" | "phone" | "status"; value: string }
  | { t: "crm"; i: number; field: "firstname" | "lastname" | "phone" | "rental_status"; value: string }
  | { t: "sync" }
  | { t: "rateLimit"; every: number };

const names = ["Ana", "ana", "Bo", "Cy", "Di"];
const phones = ["(714) 555-0101", "+17145550101", "949-555-0102", "657.555.0103"];
const statuses: AppStatus[] = ["received", "screening", "approved", "denied", "lease_signed"];

const action: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    t: fc.constant("pms" as const),
    i: fc.nat(3),
    field: fc.constantFrom("firstName" as const, "lastName" as const, "phone" as const, "status" as const),
    value: fc.constantFrom(...names, ...phones, ...statuses),
  }),
  fc.record({
    t: fc.constant("crm" as const),
    i: fc.nat(3),
    field: fc.constantFrom("firstname" as const, "lastname" as const, "phone" as const, "rental_status" as const),
    value: fc.constantFrom(...names, ...phones),
  }),
  fc.constant({ t: "sync" as const }),
  fc.record({ t: fc.constant("rateLimit" as const), every: fc.constantFrom(0, 2, 3) }),
);

describe("convergence under random edits", () => {
  it("ends in agreement (or an open conflict) and then stays quiet", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(action, { minLength: 1, maxLength: 25 }), async (actions) => {
        const h = harness({ pageSize: 2 });
        const ids = [0, 1, 2, 3].map(() => h.pms.seed(app()).id);
        await h.engine.run();

        for (const a of actions) {
          if (a.t === "sync") await h.engine.run();
          else if (a.t === "rateLimit") {
            h.crm.faults.config.rateLimitEvery = a.every;
            h.pms.faults.config.rateLimitEvery = a.every;
          } else if (a.t === "pms") {
            const v = a.field === "status" ? (statuses.includes(a.value as AppStatus) ? a.value : "screening") : a.field === "phone" ? phones[a.value.length % phones.length]! : a.value;
            h.pms.edit(ids[a.i]!, { [a.field]: v });
          } else {
            const link = h.store.getLink(ids[a.i]!);
            if (!link) continue;
            const v = a.field === "phone" ? phones[a.value.length % phones.length]! : a.value;
            h.crm.edit(link.contactId, { [a.field]: v });
          }
        }

        h.crm.faults.config.rateLimitEvery = 0;
        h.pms.faults.config.rateLimitEvery = 0;
        await h.engine.run();
        await h.engine.run();
        const quiet = await h.engine.run();
        expect(writes(quiet.ops)).toBe(0);

        const conflicted = new Set(h.store.listConflicts("open").map((c) => `${c.appId}:${c.field}`));
        for (const id of ids) {
          const link = h.store.getLink(id)!;
          const pa = h.pms.peek(id)!;
          const ct = h.crm.peek(link.contactId)!;
          for (const f of TWO_WAY_FIELDS) {
            if (conflicted.has(`${id}:${f}`)) continue;
            expect(NORMALISE[f](ct.properties[CRM_PROP[f]])).toBe(NORMALISE[f](pa[f]));
          }
          expect(ct.properties.rental_status).toBe(pa.status);
          expect(lifecycleRank(ct.properties.lifecyclestage)).toBeGreaterThanOrEqual(lifecycleRank(deriveLifecycle(pa.status)));
        }
      }),
      { numRuns: 150 },
    );
  });
});
