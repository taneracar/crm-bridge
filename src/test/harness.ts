import { SyncEngine } from "../core/engine.ts";
import type { PmsApplication } from "../core/types.ts";
import { FakeCrm, FakePms } from "../fakes/fakeApis.ts";
import { ManualClock } from "../fakes/faults.ts";
import { Store } from "../store/store.ts";

/** Fresh fakes + store + engine on a manual clock, with sleeps recorded instead of waited. */
export function harness(opts: { pageSize?: number; overlapMs?: number } = {}) {
  const clock = new ManualClock();
  const pms = new FakePms(clock);
  const crm = new FakeCrm(clock);
  const store = new Store();
  const sleeps: number[] = [];
  const engine = new SyncEngine(pms, crm, store, {
    clock,
    pageSize: opts.pageSize ?? 2,
    overlapMs: opts.overlapMs ?? 1_000,
    retry: { sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 },
  });
  return { clock, pms, crm, store, engine, sleeps };
}

let n = 0;
export function app(over: Partial<Omit<PmsApplication, "updatedAt">> = {}): Omit<PmsApplication, "updatedAt"> {
  n++;
  return {
    id: `A-${n}`,
    firstName: "Test",
    lastName: `Person${n}`,
    email: `person${n}@example.com`,
    phone: `(714) 555-01${String(n % 100).padStart(2, "0")}`,
    propertyId: "harbor-lofts",
    unit: `${n}A`,
    status: "received",
    moveInDate: "2027-01-15",
    ...over,
  };
}

/** Count of writes either system accepted, from the op log. */
export function writes(ops: { kind: string; status: string; changes?: Record<string, string> }[]): number {
  return ops.filter(
    (o) =>
      o.status === "applied" &&
      (o.kind === "crm.create" || o.kind === "crm.update" || o.kind === "pms.update" || (o.kind === "crm.adopt" && Object.keys(o.changes ?? {}).length > 0)),
  ).length;
}
