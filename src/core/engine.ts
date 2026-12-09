import { CRM_PROP, NORMALISE } from "./mapping.ts";
import { normEmail } from "./normalize.ts";
import type { CrmApi, Page, PmsApi } from "./ports.ts";
import { type AppPlan, planForApp } from "./reconcile.ts";
import { ApiError, type RetryOptions, withRetry } from "./retry.ts";
import type { CrmContact, PlannedOp, PmsApplication, RunResult, RunStats, TwoWayField } from "./types.ts";
import type { Store } from "../store/store.ts";

export interface EngineOptions {
  clock: { now(): number };
  pageSize?: number;
  /** Re-read this much before each cursor, for records committed late. */
  overlapMs?: number;
  retry?: Partial<RetryOptions>;
}

type ResultOp = RunResult["ops"][number];

const emptyStats = (): RunStats => ({
  scanned: 0,
  created: 0,
  adopted: 0,
  crmUpdates: 0,
  pmsUpdates: 0,
  conflicts: 0,
  reviews: 0,
  unchanged: 0,
  failed: 0,
  retries: 0,
});

export class SyncEngine {
  private readonly pms: PmsApi;
  private readonly crm: CrmApi;
  private readonly store: Store;
  private readonly clock: { now(): number };
  private readonly pageSize: number;
  private readonly overlapMs: number;
  private readonly retryOpts: RetryOptions;
  private running = false;

  constructor(pms: PmsApi, crm: CrmApi, store: Store, opts: EngineOptions) {
    this.pms = pms;
    this.crm = crm;
    this.store = store;
    this.clock = opts.clock;
    this.pageSize = opts.pageSize ?? 50;
    this.overlapMs = opts.overlapMs ?? 5 * 60_000;
    this.retryOpts = {
      maxAttempts: 5,
      baseDelayMs: 250,
      maxDelayMs: 8_000,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...opts.retry,
    };
  }

  /**
   * One sync pass. With dryRun the plan is computed and logged but nothing is
   * written to either system, and cursors do not move.
   */
  async run({ dryRun = false } = {}): Promise<RunResult> {
    if (this.running) throw new Error("a sync run is already in progress");
    this.running = true;
    try {
      return await this.runInner(dryRun);
    } finally {
      this.running = false;
    }
  }

  private async runInner(dryRun: boolean): Promise<RunResult> {
    const startedAt = this.clock.now();
    const runId = this.store.startRun(dryRun, startedAt);
    const stats = emptyStats();
    const ops: ResultOp[] = [];
    const call = <T>(fn: () => Promise<T>) =>
      withRetry(fn, { ...this.retryOpts, onRetry: () => stats.retries++ });

    const cursorBefore = { pms: this.store.getCursor("pms"), crm: this.store.getCursor("crm") };
    let maxPms = cursorBefore.pms;
    let maxCrm = cursorBefore.crm;
    let failedPms = Infinity;
    let failedCrm = Infinity;

    // 1. Everything that changed on either side since the cursors (minus overlap).
    const apps = new Map<string, PmsApplication>();
    for await (const a of this.pages((c) => call(() => this.pms.listModifiedSince(this.since(cursorBefore.pms), c, this.pageSize)))) {
      apps.set(a.id, a);
      maxPms = Math.max(maxPms, a.updatedAt);
    }
    const contacts = new Map<string, CrmContact>();
    const crmOnlyAppIds: string[] = [];
    for await (const c of this.pages((cur) => call(() => this.crm.listModifiedSince(this.since(cursorBefore.crm), cur, this.pageSize)))) {
      contacts.set(c.id, c);
      maxCrm = Math.max(maxCrm, c.updatedAt);
      // CRM-only leads are not pushed into the PMS: applications start there.
      const link = this.store.getLinkByContact(c.id);
      if (link && !apps.has(link.appId)) crmOnlyAppIds.push(link.appId);
    }
    for (const id of crmOnlyAppIds) {
      const a = await call(() => this.pms.get(id));
      if (a) apps.set(a.id, a);
    }

    // 2. Linked contacts we have not seen yet, in batches of 100.
    const missing = [...apps.values()]
      .map((a) => this.store.getLink(a.id)?.contactId)
      .filter((id): id is string => !!id && !contacts.has(id));
    for (let i = 0; i < missing.length; i += 100) {
      const batch = await call(() => this.crm.batchRead(missing.slice(i, i + 100)));
      for (const c of batch) contacts.set(c.id, c);
    }

    // 3. Plan and apply, one application at a time, oldest change first.
    const ordered = [...apps.values()].sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));
    // Dry run only: contacts this run *would* have created, so a later application
    // with the same email is planned the way a real run would handle it.
    const plannedCreates = new Map<string, string>();
    for (const app of ordered) {
      stats.scanned++;
      const link = this.store.getLink(app.id);
      const linked = link ? (contacts.get(link.contactId) ?? null) : null;

      if (link && linked && app.updatedAt <= link.pmsVersion && linked.updatedAt <= link.crmVersion) {
        stats.unchanged++; // seen again only because of the overlap window
        continue;
      }
      if (this.store.reviewedAt(app.id, app.updatedAt, linked?.updatedAt ?? 0)) {
        stats.unchanged++; // waiting on a person; nothing new since the review was raised
        continue;
      }

      try {
        let emailMatch: CrmContact | null = null;
        let emailMatchLinkedTo: string | null = null;
        if (!link) {
          emailMatch = await call(() => this.crm.searchByEmail(app.email));
          if (emailMatch) emailMatchLinkedTo = this.store.getLinkByContact(emailMatch.id)?.appId ?? null;
          const plannedBy = plannedCreates.get(normEmail(app.email));
          if (dryRun && !emailMatch && plannedBy) {
            emailMatch = { id: "(planned)", properties: { email: app.email }, updatedAt: 0, archived: false };
            emailMatchLinkedTo = plannedBy;
          }
        }
        const plan = planForApp({ app, link, linkedContact: linked, emailMatch, emailMatchLinkedTo });

        if (dryRun) {
          if (plan.ops.some((o) => o.kind === "crm.create")) plannedCreates.set(normEmail(app.email), app.id);
          for (const op of plan.ops) ops.push({ ...op, status: "planned" });
          countPlanned(plan.ops, stats);
          continue;
        }
        const applied = await this.apply(app, link?.contactId ?? null, linked, plan, call, stats);
        ops.push(...applied);
      } catch (e) {
        stats.failed++;
        failedPms = Math.min(failedPms, app.updatedAt);
        if (linked) failedCrm = Math.min(failedCrm, linked.updatedAt);
        ops.push({ appId: app.id, kind: "skip", status: "failed", error: describe(e) });
      }
    }

    // 4. Cursors: never move past a record that failed, so it is read again next run.
    const cursorAfter = dryRun
      ? cursorBefore
      : {
          pms: Number.isFinite(failedPms) ? failedPms : maxPms,
          crm: Number.isFinite(failedCrm) ? failedCrm : maxCrm,
        };
    if (!dryRun) {
      this.store.setCursor("pms", cursorAfter.pms);
      this.store.setCursor("crm", cursorAfter.crm);
    }

    const finishedAt = this.clock.now();
    this.store.finishRun(runId, finishedAt, stats, ops);
    return { runId, dryRun, startedAt, finishedAt, ops, stats, cursorBefore, cursorAfter };
  }

  private async apply(
    app: PmsApplication,
    linkedContactId: string | null,
    linkedContact: CrmContact | null,
    plan: AppPlan,
    call: <T>(fn: () => Promise<T>) => Promise<T>,
    stats: RunStats,
    depth = 0,
  ): Promise<ResultOp[]> {
    const out: ResultOp[] = [];
    let contactId = linkedContactId;
    // Versions are the ones we READ, not the ones our writes produce: if someone
    // edits between our read and our write, the next run still looks at it.
    let crmVersion = linkedContact?.updatedAt ?? 0;
    const pmsVersion = app.updatedAt;
    const at = this.clock.now();

    for (const op of plan.ops) {
      switch (op.kind) {
        case "crm.create": {
          try {
            const c = await call(() => this.crm.create(op.changes!));
            contactId = c.id;
            crmVersion = 0;
            stats.created++;
            out.push({ ...op, contactId: c.id, status: "applied" });
          } catch (e) {
            // Someone created the contact between our search and our create: adopt it instead.
            if (e instanceof ApiError && e.status === 409 && depth === 0) {
              const existing = await call(() => this.crm.searchByEmail(app.email));
              const linkedTo = existing ? (this.store.getLinkByContact(existing.id)?.appId ?? null) : null;
              const retryPlan = planForApp({ app, link: null, linkedContact: null, emailMatch: existing, emailMatchLinkedTo: linkedTo });
              out.push({ ...op, status: "failed", error: "409 on create, re-planned as adopt" });
              return [...out, ...(await this.apply(app, null, null, retryPlan, call, stats, depth + 1))];
            }
            throw e;
          }
          break;
        }
        case "crm.adopt": {
          contactId = op.contactId!;
          if (op.changes && Object.keys(op.changes).length) {
            await call(() => this.crm.update(op.contactId!, op.changes!));
          }
          stats.adopted++;
          out.push({ ...op, status: "applied" });
          break;
        }
        case "crm.update": {
          await call(() => this.crm.update(op.contactId!, op.changes!));
          stats.crmUpdates++;
          out.push({ ...op, status: "applied" });
          break;
        }
        case "pms.update": {
          await call(() => this.pms.update(app.id, op.changes as Partial<Record<TwoWayField, string>>));
          stats.pmsUpdates++;
          out.push({ ...op, status: "applied" });
          break;
        }
        case "conflict":
          stats.conflicts++;
          out.push({ ...op, status: "applied" });
          break;
        case "review":
          stats.reviews++;
          out.push({ ...op, status: "applied" });
          break;
        case "skip":
          stats.unchanged++;
          out.push({ ...op, status: "applied" });
          break;
      }
    }

    // Bookkeeping in one transaction once both systems accepted the writes.
    this.store.tx(() => {
      for (const c of plan.conflicts) {
        this.store.upsertConflict({ appId: app.id, contactId: contactId!, ...c }, at);
      }
      for (const op of plan.ops) {
        if (op.kind === "review") {
          const [kind, ...rest] = (op.note ?? "").split(": ");
          this.store.upsertReview(app.id, kind!, rest.join(": "), at, { app: app.updatedAt, crm: linkedContact?.updatedAt ?? 0 });
        }
      }
      if (plan.nextBaseline && contactId) {
        const stillConflicted = new Set(plan.conflicts.map((c) => c.field));
        for (const c of this.store.listConflicts("open")) {
          if (c.appId === app.id && !stillConflicted.has(c.field)) {
            this.store.resolveConflict(c.id, "converged: both sides now agree", at);
          }
        }
        this.store.upsertLink({ appId: app.id, contactId, baseline: plan.nextBaseline, pmsVersion, crmVersion });
        // The record syncs again, so older identity reviews for it are stale.
        const raisedNow = new Set(plan.ops.filter((o) => o.kind === "review").map((o) => (o.note ?? "").split(": ")[0]));
        for (const r of this.store.listReviews("open")) {
          if (r.appId === app.id && !raisedNow.has(r.kind)) this.store.dismissReview(r.id);
        }
      }
    });
    return out;
  }

  /**
   * A person picked a value for a conflicted field. Writes it to whichever side
   * differs and records it as the new baseline. Versions are left alone so the
   * next run still reconciles every other field of this record.
   */
  async resolveConflict(id: number, choice: "pms" | "crm" | { value: string }): Promise<void> {
    const conflict = this.store.getConflict(id);
    if (!conflict || conflict.status !== "open") throw new ApiError(404, `no open conflict ${id}`);
    const link = this.store.getLink(conflict.appId);
    if (!link) throw new ApiError(409, `application ${conflict.appId} is not linked`);
    const call = <T>(fn: () => Promise<T>) => withRetry(fn, this.retryOpts);

    const app = await call(() => this.pms.get(conflict.appId));
    const [contact] = await call(() => this.crm.batchRead([link.contactId]));
    if (!app || !contact) throw new ApiError(409, "record is gone on one side; see the review queue");

    const f = conflict.field;
    const prop = CRM_PROP[f];
    const value = (choice === "pms" ? app[f] : choice === "crm" ? (contact.properties[prop] ?? "") : choice.value).trim();
    const norm = NORMALISE[f];

    if (norm(app[f]) !== norm(value)) await call(() => this.pms.update(app.id, { [f]: value }));
    if (norm(contact.properties[prop]) !== norm(value)) await call(() => this.crm.update(contact.id, { [prop]: value }));

    const label = typeof choice === "string" ? choice : "custom";
    this.store.tx(() => {
      this.store.upsertLink({ ...link, baseline: { ...link.baseline, [f]: norm(value) } });
      this.store.resolveConflict(id, `${label}: ${value}`, this.clock.now());
    });
  }

  private since(cursor: number): number {
    return Math.max(0, cursor - this.overlapMs);
  }

  private async *pages<T>(fetchPage: (cursor: string | null) => Promise<Page<T>>): AsyncGenerator<T> {
    let cursor: string | null = null;
    do {
      const page: Page<T> = await fetchPage(cursor);
      yield* page.items;
      cursor = page.next;
    } while (cursor);
  }
}

function countPlanned(ops: PlannedOp[], s: RunStats): void {
  for (const op of ops) {
    if (op.kind === "crm.create") s.created++;
    else if (op.kind === "crm.adopt") s.adopted++;
    else if (op.kind === "crm.update") s.crmUpdates++;
    else if (op.kind === "pms.update") s.pmsUpdates++;
    else if (op.kind === "conflict") s.conflicts++;
    else if (op.kind === "review") s.reviews++;
    else s.unchanged++;
  }
}

function describe(e: unknown): string {
  if (e instanceof ApiError) return `${e.status}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}
