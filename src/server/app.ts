import { Hono } from "hono";
import { SyncEngine } from "../core/engine.ts";
import { ApiError } from "../core/retry.ts";
import type { AppStatus } from "../core/types.ts";
import { FakeCrm, FakePms } from "../fakes/fakeApis.ts";
import { type Clock, SystemClock } from "../fakes/faults.ts";
import { seedDemo } from "../fakes/seed.ts";
import { Store } from "../store/store.ts";

export interface Bridge {
  clock: Clock;
  pms: FakePms;
  crm: FakeCrm;
  store: Store;
  engine: SyncEngine;
}

export function createBridge(opts: { clock?: Clock; dbPath?: string; sleep?: (ms: number) => Promise<void> } = {}): Bridge {
  const clock = opts.clock ?? new SystemClock();
  const pms = new FakePms(clock);
  const crm = new FakeCrm(clock);
  seedDemo(pms, crm);
  const store = new Store(opts.dbPath);
  const engine = new SyncEngine(pms, crm, store, {
    clock,
    pageSize: 3, // small on purpose so the demo exercises pagination
    retry: { baseDelayMs: 50, maxDelayMs: 1_000, ...(opts.sleep ? { sleep: opts.sleep } : {}) },
  });
  // Demo Retry-After is short so a rate-limited run still finishes quickly.
  pms.faults.config.retryAfterMs = 150;
  crm.faults.config.retryAfterMs = 150;
  return { clock, pms, crm, store, engine };
}

const STATUSES: AppStatus[] = ["received", "screening", "approved", "denied", "lease_signed"];
const PMS_EDITABLE = ["firstName", "lastName", "phone", "email", "status", "moveInDate", "unit"] as const;

/** HTTP API for the operator UI. The /api/sim routes stand in for people using the two real systems. */
export function createApi(make: () => Bridge = () => createBridge()) {
  let b = make();
  const api = new Hono().basePath("/api");

  api.onError((err, c) => {
    if (err instanceof ApiError) return c.json({ error: err.message }, err.status as 400);
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  });

  api.get("/state", (c) =>
    c.json({
      pms: b.pms.all(),
      crm: b.crm.all(),
      links: b.store.allLinks(),
      conflicts: b.store.listConflicts("open"),
      reviews: b.store.listReviews("open"),
      runs: b.store.listRuns(10),
      cursors: { pms: b.store.getCursor("pms"), crm: b.store.getCursor("crm") },
      faults: { rateLimitEvery: b.crm.faults.config.rateLimitEvery },
    }),
  );

  api.post("/sync", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
    return c.json(await b.engine.run({ dryRun: body.dryRun === true }));
  });

  api.post("/conflicts/:id/resolve", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { choice?: string; value?: string };
    const id = Number(c.req.param("id"));
    if (body.choice === "pms" || body.choice === "crm") await b.engine.resolveConflict(id, body.choice);
    else if (body.choice === "custom" && typeof body.value === "string" && body.value.trim())
      await b.engine.resolveConflict(id, { value: body.value });
    else return c.json({ error: "choice must be pms, crm or custom with a value" }, 400);
    return c.json({ ok: true });
  });

  api.post("/reviews/:id/dismiss", (c) => {
    const ok = b.store.dismissReview(Number(c.req.param("id")));
    return ok ? c.json({ ok }) : c.json({ error: "no open review with that id" }, 404);
  });

  // ---- simulation: what agents do in the two systems between syncs ----
  api.post("/sim/pms/:id", async (c) => {
    const body = (await c.req.json()) as Record<string, string>;
    const patch: Record<string, string> = {};
    for (const k of PMS_EDITABLE) if (typeof body[k] === "string") patch[k] = body[k];
    if (patch.status && !STATUSES.includes(patch.status as AppStatus)) return c.json({ error: "unknown status" }, 400);
    if (!b.pms.peek(c.req.param("id"))) return c.json({ error: "no such application" }, 404);
    return c.json(b.pms.edit(c.req.param("id"), patch));
  });

  api.post("/sim/crm/:id", async (c) => {
    const body = (await c.req.json()) as Record<string, string>;
    if (!b.crm.peek(c.req.param("id"))) return c.json({ error: "no such contact" }, 404);
    return c.json(b.crm.edit(c.req.param("id"), body));
  });

  api.post("/sim/crm/:id/archive", (c) => {
    if (!b.crm.peek(c.req.param("id"))) return c.json({ error: "no such contact" }, 404);
    b.crm.archive(c.req.param("id"));
    return c.json({ ok: true });
  });

  api.post("/sim/faults", async (c) => {
    const { rateLimitEvery } = (await c.req.json()) as { rateLimitEvery?: number };
    const n = Math.max(0, Math.min(50, Math.floor(Number(rateLimitEvery) || 0)));
    b.crm.faults.config.rateLimitEvery = n;
    b.pms.faults.config.rateLimitEvery = n;
    return c.json({ rateLimitEvery: n });
  });

  api.post("/sim/reset", (c) => {
    b = make();
    return c.json({ ok: true });
  });

  return api;
}
