import { describe, expect, it } from "vitest";
import { ManualClock } from "../fakes/faults.ts";
import { createApi, createBridge } from "./app.ts";

const api = () => createApi(() => createBridge({ clock: new ManualClock(), sleep: async () => {} }));
// Response bodies are checked field by field below; `any` keeps the assertions readable.
// oxlint-disable-next-line no-explicit-any
const j = async (res: Response | Promise<Response>): Promise<any> => (await res).json();
const post = (body?: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body ?? {}),
});

describe("HTTP API on the seeded demo", () => {
  it("first sync over the demo data: creates, adopts, flags the duplicate and the name conflict", async () => {
    const a = api();
    const r = await j(a.request("/api/sync", post()));
    expect(r.stats).toMatchObject({ scanned: 7, created: 4, adopted: 2, conflicts: 1, reviews: 1, failed: 0 });
    const s = await j(a.request("/api/state"));
    expect(s.links).toHaveLength(6);
    expect(s.conflicts[0]).toMatchObject({ appId: "A-1005", field: "lastName" });
    expect(s.reviews[0]).toMatchObject({ appId: "A-1007", kind: "duplicate_applicant" });
    // Priya was a sales-qualified lead already: the bridge must not demote her to "lead".
    const priya = s.crm.find((c: { properties: { email: string } }) => c.properties.email === "priya.raman@example.com");
    expect(priya.properties.lifecyclestage).toBe("salesqualifiedlead");
    // CRM-only lead is left alone.
    expect(s.crm.find((c: { properties: { email: string } }) => c.properties.email === "ava.torres@example.com").properties.rental_status).toBeUndefined();
  });

  it("dry run returns planned ops and changes nothing", async () => {
    const a = api();
    const r = await j(a.request("/api/sync", post({ dryRun: true })));
    expect(r.dryRun).toBe(true);
    expect(r.ops.every((o: { status: string }) => o.status === "planned")).toBe(true);
    const s = await j(a.request("/api/state"));
    expect(s.links).toHaveLength(0);
    expect(s.crm).toHaveLength(3);
    // The plan is a faithful preview: the real run then does exactly that.
    const real = await j(a.request("/api/sync", post()));
    expect(r.stats).toEqual(real.stats);
  });

  it("resolves a conflict through the API and validates the choice", async () => {
    const a = api();
    await a.request("/api/sync", post());
    const s = await j(a.request("/api/state"));
    const id = s.conflicts[0].id;
    expect((await a.request(`/api/conflicts/${id}/resolve`, post({ choice: "nope" }))).status).toBe(400);
    expect((await a.request(`/api/conflicts/${id}/resolve`, post({ choice: "crm" }))).status).toBe(200);
    expect((await a.request(`/api/conflicts/${id}/resolve`, post({ choice: "crm" }))).status).toBe(404);
    const after = await j(a.request("/api/state"));
    expect(after.pms.find((x: { id: string }) => x.id === "A-1005").lastName).toBe("Park-Kim");
  });

  it("an invalid phone chosen in a custom resolution is rejected by the PMS with 422", async () => {
    const a = api();
    await a.request("/api/sync", post());
    // Make a phone conflict on A-1001.
    const s = await j(a.request("/api/state"));
    const link = s.links.find((l: { appId: string }) => l.appId === "A-1001");
    await a.request("/api/sim/pms/A-1001", post({ phone: "949-555-0111" }));
    await a.request(`/api/sim/crm/${link.contactId}`, post({ phone: "949-555-0122" }));
    await a.request("/api/sync", post());
    const st = await j(a.request("/api/state"));
    const conf = st.conflicts.find((c: { field: string }) => c.field === "phone");
    const res = await a.request(`/api/conflicts/${conf.id}/resolve`, post({ choice: "custom", value: "front desk" }));
    expect(res.status).toBe(422);
  });

  it("sim routes validate input, dismiss works once, reset reseeds", async () => {
    const a = api();
    expect((await a.request("/api/sim/pms/A-1001", post({ status: "moved_in" }))).status).toBe(400);
    expect((await a.request("/api/sim/pms/A-9999", post({ phone: "1" }))).status).toBe(404);
    await a.request("/api/sync", post());
    const s = await j(a.request("/api/state"));
    const rid = s.reviews[0].id;
    expect((await a.request(`/api/reviews/${rid}/dismiss`, post())).status).toBe(200);
    expect((await a.request(`/api/reviews/${rid}/dismiss`, post())).status).toBe(404);
    await a.request("/api/sim/reset", post());
    const fresh = await j(a.request("/api/state"));
    expect(fresh.links).toHaveLength(0);
    expect(fresh.runs).toHaveLength(0);
  });

  it("rate-limit toggle is clamped and the sync still completes", async () => {
    const a = api();
    const f = await j(a.request("/api/sim/faults", post({ rateLimitEvery: 999 })));
    expect(f.rateLimitEvery).toBe(50);
    await a.request("/api/sim/faults", post({ rateLimitEvery: 2 }));
    const r = await j(a.request("/api/sync", post()));
    expect(r.stats.failed).toBe(0);
    expect(r.stats.retries).toBeGreaterThan(0);
  });
});
