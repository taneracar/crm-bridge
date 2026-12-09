import type { ConflictRecord, CrmContact, Link, PmsApplication, RunResult } from "../core/types.ts";

export interface ReviewItem {
  id: number;
  appId: string;
  kind: string;
  detail: string;
}

export interface RunSummary {
  id: number;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number | null;
  stats: RunResult["stats"] | null;
}

export interface BridgeState {
  pms: PmsApplication[];
  crm: CrmContact[];
  links: Link[];
  conflicts: ConflictRecord[];
  reviews: ReviewItem[];
  runs: RunSummary[];
  cursors: { pms: number; crm: number };
  faults: { rateLimitEvery: number };
}

async function req<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

export const api = {
  state: () => req<BridgeState>("/api/state"),
  sync: (dryRun: boolean) => req<RunResult>("/api/sync", { dryRun }),
  resolve: (id: number, choice: "pms" | "crm" | "custom", value?: string) =>
    req<{ ok: true }>(`/api/conflicts/${id}/resolve`, { choice, value }),
  dismiss: (id: number) => req<{ ok: true }>(`/api/reviews/${id}/dismiss`, {}),
  editPms: (id: string, patch: Record<string, string>) => req<PmsApplication>(`/api/sim/pms/${id}`, patch),
  editCrm: (id: string, props: Record<string, string>) => req<CrmContact>(`/api/sim/crm/${id}`, props),
  faults: (rateLimitEvery: number) => req<{ rateLimitEvery: number }>("/api/sim/faults", { rateLimitEvery }),
  reset: () => req<{ ok: true }>("/api/sim/reset", {}),
};
