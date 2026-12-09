import { describe, expect, it } from "vitest";
import { app, harness, writes } from "../test/harness.ts";

describe("first sync", () => {
  it("creates a CRM contact for every new application, across pages", async () => {
    const h = harness({ pageSize: 2 });
    for (let i = 0; i < 5; i++) h.pms.seed(app());
    const r = await h.engine.run();
    expect(r.stats.created).toBe(5);
    expect(h.crm.all()).toHaveLength(5);
    expect(h.store.allLinks()).toHaveLength(5);
    const c = h.crm.all()[0]!;
    expect(c.properties).toMatchObject({ rental_status: "received", lifecyclestage: "lead", desired_move_in: "2027-01-15" });
  });

  it("adopts an existing contact by email instead of creating a duplicate (case-insensitive)", async () => {
    const h = harness();
    const existing = h.crm.seed({ email: "jo@example.com", firstname: "Jo", lastname: "Ng", phone: "+17145550100", lifecyclestage: "lead" });
    h.pms.seed(app({ email: "JO@Example.com ", firstName: "Jo", lastName: "Ng", phone: "714-555-0100" }));
    const r = await h.engine.run();
    expect(r.stats).toMatchObject({ created: 0, adopted: 1, conflicts: 0 });
    expect(h.crm.all()).toHaveLength(1);
    expect(h.store.allLinks()[0]!.contactId).toBe(existing.id);
  });

  it("on adoption fills blanks from either side but turns real disagreements into conflicts", async () => {
    const h = harness();
    h.crm.seed({ email: "lp@example.com", firstname: "Lena", lastname: "Park-Kim", phone: "" });
    const a = h.pms.seed(app({ email: "lp@example.com", firstName: "Lena", lastName: "Park", phone: "(949) 555-0133" }));
    const r = await h.engine.run();
    expect(r.stats.conflicts).toBe(1);
    const [conf] = h.store.listConflicts("open");
    expect(conf).toMatchObject({ appId: a.id, field: "lastName", pms: "Park", crm: "Park-Kim" });
    // phone was blank in the CRM → filled from the PMS, not a conflict
    expect(h.crm.all()[0]!.properties.phone).toBe("(949) 555-0133");
  });

  it("does not auto-merge a second application with the same email: it goes to review", async () => {
    const h = harness();
    h.pms.seed(app({ id: "A-x1", email: "twice@example.com" }));
    h.pms.seed(app({ id: "A-x2", email: "twice@example.com" }));
    const r = await h.engine.run();
    expect(r.stats.created).toBe(1);
    expect(r.stats.reviews).toBe(1);
    expect(h.store.listReviews("open")).toEqual([
      expect.objectContaining({ appId: "A-x2", kind: "duplicate_applicant" }),
    ]);
  });
});

describe("idempotency and echo suppression", () => {
  it("a second and third run write nothing", async () => {
    const h = harness();
    for (let i = 0; i < 4; i++) h.pms.seed(app());
    await h.engine.run();
    const second = await h.engine.run();
    const third = await h.engine.run();
    expect(writes(second.ops)).toBe(0);
    expect(writes(third.ops)).toBe(0);
    // The third run should not even reconcile: versions are recorded after the echo pass.
    expect(third.ops).toEqual([]);
  });

  it("a record waiting in the review queue is not re-planned until it changes (found by the e2e test)", async () => {
    const h = harness({ overlapMs: 60_000 });
    h.pms.seed(app({ email: "dup@example.com" }));
    const second = h.pms.seed(app({ email: "dup@example.com" }));
    await h.engine.run();
    await h.engine.run();
    const quiet = await h.engine.run();
    expect(quiet.ops).toEqual([]);
    h.pms.edit(second.id, { email: "dup2@example.com" });
    const fixed = await h.engine.run();
    expect(fixed.stats.created).toBe(1);
    expect(h.store.listReviews("open")).toEqual([]);
  });

  it("dry run plans the same work but writes nothing and keeps cursors", async () => {
    const h = harness();
    h.pms.seed(app());
    h.pms.seed(app());
    const dry = await h.engine.run({ dryRun: true });
    expect(dry.stats.created).toBe(2);
    expect(dry.ops.every((o) => o.status === "planned")).toBe(true);
    expect(h.crm.all()).toHaveLength(0);
    expect(h.store.getCursor("pms")).toBe(0);
    const real = await h.engine.run();
    expect(real.stats.created).toBe(2);
  });

  it("dry run predicts the duplicate-applicant review a real run would raise (found by the e2e test)", async () => {
    const h = harness();
    h.pms.seed(app({ email: "same@example.com" }));
    h.pms.seed(app({ email: "Same@example.com" }));
    const dry = await h.engine.run({ dryRun: true });
    const real = await h.engine.run();
    expect(dry.stats).toEqual({ ...real.stats, retries: 0 });
    expect(dry.stats).toMatchObject({ created: 1, reviews: 1 });
  });
});

describe("incremental changes", () => {
  async function linked() {
    const h = harness();
    const a = h.pms.seed(app({ firstName: "Maya", lastName: "Chen", phone: "(714) 555-0142", status: "screening" }));
    await h.engine.run();
    await h.engine.run(); // echo pass
    const contactId = h.store.getLink(a.id)!.contactId;
    return { h, a, contactId };
  }

  it("a PMS status change flows to the CRM and moves lifecycle forward", async () => {
    const { h, a, contactId } = await linked();
    h.pms.edit(a.id, { status: "approved" });
    await h.engine.run();
    expect(h.crm.peek(contactId)!.properties).toMatchObject({ rental_status: "approved", lifecyclestage: "opportunity" });
  });

  it("lifecycle never moves backward, even if the application does", async () => {
    const { h, a, contactId } = await linked();
    h.crm.edit(contactId, { lifecyclestage: "customer" });
    h.pms.edit(a.id, { status: "denied" });
    await h.engine.run();
    expect(h.crm.peek(contactId)!.properties).toMatchObject({ rental_status: "denied", lifecyclestage: "customer" });
  });

  it("a CRM phone edit flows back to the PMS", async () => {
    const { h, a, contactId } = await linked();
    h.crm.edit(contactId, { phone: "949-555-0199" });
    const r = await h.engine.run();
    expect(r.stats.pmsUpdates).toBe(1);
    expect(h.pms.peek(a.id)!.phone).toBe("949-555-0199");
  });

  it("formatting-only differences are not changes", async () => {
    const { h, contactId } = await linked();
    h.crm.edit(contactId, { phone: "+1 714 555 0142", firstname: "  maya " });
    const r = await h.engine.run();
    expect(writes(r.ops)).toBe(0);
  });

  it("a CRM edit to a PMS-owned field is overwritten from the PMS", async () => {
    const { h, contactId } = await linked();
    h.crm.edit(contactId, { rental_status: "lease_signed" });
    await h.engine.run();
    expect(h.crm.peek(contactId)!.properties.rental_status).toBe("screening");
  });

  it("both sides changing the same field opens one conflict and leaves both values alone", async () => {
    const { h, a, contactId } = await linked();
    h.pms.edit(a.id, { lastName: "Chen-Lopez" });
    h.crm.edit(contactId, { lastname: "Lopez" });
    await h.engine.run();
    await h.engine.run();
    expect(h.store.listConflicts("open")).toHaveLength(1);
    expect(h.pms.peek(a.id)!.lastName).toBe("Chen-Lopez");
    expect(h.crm.peek(contactId)!.properties.lastname).toBe("Lopez");
  });

  it("different fields changed on each side merge without a conflict", async () => {
    const { h, a, contactId } = await linked();
    h.pms.edit(a.id, { lastName: "Chen-Lopez" });
    h.crm.edit(contactId, { phone: "949-555-0199" });
    const r = await h.engine.run();
    expect(r.stats.conflicts).toBe(0);
    expect(h.crm.peek(contactId)!.properties.lastname).toBe("Chen-Lopez");
    expect(h.pms.peek(a.id)!.phone).toBe("949-555-0199");
  });

  it("an invalid CRM phone is not pushed into the PMS; it goes to review", async () => {
    const { h, a, contactId } = await linked();
    h.crm.edit(contactId, { phone: "call front desk" });
    const r = await h.engine.run();
    expect(r.stats.failed).toBe(0);
    expect(h.pms.peek(a.id)!.phone).toBe("(714) 555-0142");
    expect(h.store.listReviews("open")).toEqual([expect.objectContaining({ kind: "invalid_value" })]);
  });

  it("an email change on one side stops syncing that record and asks a person", async () => {
    const { h, a } = await linked();
    h.pms.edit(a.id, { email: "maya.new@example.com", lastName: "Chen-Lopez" });
    await h.engine.run();
    expect(h.store.listReviews("open")).toEqual([expect.objectContaining({ kind: "email_mismatch" })]);
    expect(h.crm.all()[0]!.properties.lastname).toBe("Chen");
  });

  it("an archived CRM contact is reported, not silently recreated", async () => {
    const { h, a, contactId } = await linked();
    h.crm.archive(contactId);
    h.pms.edit(a.id, { status: "approved" });
    await h.engine.run();
    expect(h.crm.all().filter((c) => !c.archived)).toHaveLength(0);
    expect(h.store.listReviews("open")).toEqual([expect.objectContaining({ kind: "contact_archived" })]);
  });
});

describe("conflict resolution", () => {
  async function conflicted() {
    const h = harness();
    const a = h.pms.seed(app({ lastName: "Chen" }));
    await h.engine.run();
    await h.engine.run();
    const contactId = h.store.getLink(a.id)!.contactId;
    h.pms.edit(a.id, { lastName: "Chen-Lopez" });
    h.crm.edit(contactId, { lastname: "Lopez" });
    await h.engine.run();
    return { h, a, contactId, conflict: h.store.listConflicts("open")[0]! };
  }

  it("keeping the CRM value writes it to the PMS and closes the conflict", async () => {
    const { h, a, contactId, conflict } = await conflicted();
    await h.engine.resolveConflict(conflict.id, "crm");
    expect(h.pms.peek(a.id)!.lastName).toBe("Lopez");
    expect(h.crm.peek(contactId)!.properties.lastname).toBe("Lopez");
    expect(h.store.listConflicts("open")).toHaveLength(0);
    const after = await h.engine.run();
    expect(writes(after.ops)).toBe(0);
    expect(h.store.listConflicts("open")).toHaveLength(0);
  });

  it("a custom value is written to both sides", async () => {
    const { h, a, contactId, conflict } = await conflicted();
    await h.engine.resolveConflict(conflict.id, { value: "Chen Lopez" });
    expect(h.pms.peek(a.id)!.lastName).toBe("Chen Lopez");
    expect(h.crm.peek(contactId)!.properties.lastname).toBe("Chen Lopez");
  });

  it("resolving does not swallow an unrelated change made on the other field meanwhile", async () => {
    const { h, a, contactId, conflict } = await conflicted();
    h.crm.edit(contactId, { phone: "949-555-0199" });
    await h.engine.resolveConflict(conflict.id, "pms");
    await h.engine.run();
    expect(h.pms.peek(a.id)!.phone).toBe("949-555-0199");
  });

  it("a conflict closes by itself when people make the two sides agree", async () => {
    const { h, contactId } = await conflicted();
    h.crm.edit(contactId, { lastname: "Chen-Lopez" });
    await h.engine.run();
    const all = h.store.listConflicts();
    expect(all[0]).toMatchObject({ status: "resolved", resolution: expect.stringContaining("converged") });
  });

  it("resolving twice is refused", async () => {
    const { h, conflict } = await conflicted();
    await h.engine.resolveConflict(conflict.id, "pms");
    await expect(h.engine.resolveConflict(conflict.id, "pms")).rejects.toThrow(/no open conflict/);
  });
});

describe("failures, retries and the cursor", () => {
  it("honours Retry-After on 429 and still finishes", async () => {
    const h = harness();
    for (let i = 0; i < 4; i++) h.pms.seed(app());
    h.crm.faults.config.rateLimitEvery = 3;
    h.crm.faults.config.retryAfterMs = 1234;
    const r = await h.engine.run();
    expect(r.stats.created).toBe(4);
    expect(r.stats.retries).toBeGreaterThan(0);
    expect(h.sleeps.every((ms) => ms === 1234)).toBe(true);
  });

  it("does not retry a 4xx that is not 429", async () => {
    const h = harness();
    h.pms.seed(app());
    h.crm.faults.failNext("create", 400, "property desired_move_in has an invalid value");
    const r = await h.engine.run();
    expect(r.stats.failed).toBe(1);
    expect(r.stats.retries).toBe(0);
    expect(r.ops.at(-1)!.error).toMatch(/^400/);
  });

  it("one failing record does not stop the others, and the cursor stays behind it", async () => {
    const h = harness();
    const first = h.pms.seed(app());
    h.pms.seed(app());
    h.pms.seed(app());
    h.crm.faults.failNext("create", 503, "upstream unavailable", 5); // exhausts 5 attempts for the first record
    const r = await h.engine.run();
    expect(r.stats.failed).toBe(1);
    expect(r.stats.created).toBe(2);
    expect(r.cursorAfter.pms).toBe(first.updatedAt);
    // Next run picks it up; the two that worked are not written again.
    const again = await h.engine.run();
    expect(again.stats.created).toBe(1);
    expect(h.crm.all()).toHaveLength(3);
  });

  it("a partial apply heals on the next run (CRM written, PMS write failed)", async () => {
    const h = harness();
    const a = h.pms.seed(app({ lastName: "Chen" }));
    await h.engine.run();
    await h.engine.run();
    const contactId = h.store.getLink(a.id)!.contactId;
    h.pms.edit(a.id, { status: "approved" });
    h.crm.edit(contactId, { phone: "949-555-0199" });
    h.pms.faults.failNext("update", 500, "boom", 5);
    const r = await h.engine.run();
    expect(r.stats.failed).toBe(1);
    expect(h.crm.peek(contactId)!.properties.rental_status).toBe("approved"); // this half landed
    const again = await h.engine.run();
    expect(again.stats.failed).toBe(0);
    expect(h.pms.peek(a.id)!.phone).toBe("949-555-0199");
    expect(h.store.listConflicts("open")).toHaveLength(0);
  });

  it("a create that races another writer (409) adopts the contact that won", async () => {
    const h = harness();
    const a = h.pms.seed(app({ email: "race@example.com" }));
    // The contact appears between our search and our create.
    const realSearch = h.crm.searchByEmail.bind(h.crm);
    let searched = 0;
    h.crm.searchByEmail = async (email) => {
      searched++;
      if (searched === 1) {
        const r = await realSearch(email);
        h.crm.seed({ email: "race@example.com", firstname: a.firstName, lastname: a.lastName, phone: a.phone });
        return r;
      }
      return realSearch(email);
    };
    const r = await h.engine.run();
    expect(r.stats.adopted).toBe(1);
    expect(h.crm.all()).toHaveLength(1);
    expect(h.store.getLink(a.id)!.contactId).toBe(h.crm.all()[0]!.id);
  });

  it("a record committed late (older updatedAt than the cursor) is still picked up within the overlap window", async () => {
    const h = harness({ overlapMs: 10_000 });
    h.pms.seed(app());
    await h.engine.run();
    // Simulate a row whose updatedAt is earlier than what we already saw.
    h.clock.advance(-5_000);
    h.pms.seed(app({ id: "A-late" }));
    h.clock.advance(5_000);
    await h.engine.run();
    expect(h.store.getLink("A-late")).not.toBeNull();
  });

  it("refuses to run twice at once", async () => {
    const h = harness();
    h.pms.seed(app());
    const first = h.engine.run();
    await expect(h.engine.run()).rejects.toThrow(/already in progress/);
    await first;
  });
});
