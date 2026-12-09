// In-memory stand-ins for a property-management API (AppFolio-shaped) and a
// CRM API (HubSpot-shaped). They are FAKES: no real system is called. They copy
// the behaviour that matters to a sync: server-set updatedAt, keyset
// pagination, a 409 on duplicate email, 404 on archived records, field
// validation, and injectable 429/5xx failures.

import { isValidPhone, normEmail } from "../core/normalize.ts";
import type { CrmApi, Page, PmsApi } from "../core/ports.ts";
import { ApiError } from "../core/retry.ts";
import type { CrmContact, PmsApplication, TwoWayField } from "../core/types.ts";
import { type Clock, Faults } from "./faults.ts";

function keysetPage<T extends { id: string; updatedAt: number }>(
  all: T[],
  since: number,
  cursor: string | null,
  limit: number,
): Page<T> {
  const sorted = all
    .filter((x) => x.updatedAt >= since)
    .sort((a, b) => a.updatedAt - b.updatedAt || a.id.localeCompare(b.id));
  let start = 0;
  if (cursor) {
    const [ts, id] = decodeCursor(cursor);
    start = sorted.findIndex((x) => x.updatedAt > ts || (x.updatedAt === ts && x.id > id));
    if (start === -1) start = sorted.length;
  }
  const items = sorted.slice(start, start + limit);
  const last = items.at(-1);
  const next = start + limit < sorted.length && last ? encodeCursor(last.updatedAt, last.id) : null;
  return { items: items.map((x) => structuredClone(x)), next };
}

function encodeCursor(ts: number, id: string): string {
  return Buffer.from(`${ts}:${id}`).toString("base64url");
}

function decodeCursor(c: string): [number, string] {
  const s = Buffer.from(c, "base64url").toString();
  const i = s.indexOf(":");
  return [Number(s.slice(0, i)), s.slice(i + 1)];
}

export class FakePms implements PmsApi {
  readonly faults = new Faults();
  private readonly apps = new Map<string, PmsApplication>();
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  // ---- API surface used by the bridge ----
  async listModifiedSince(since: number, cursor: string | null, limit: number): Promise<Page<PmsApplication>> {
    this.faults.check("list");
    return keysetPage([...this.apps.values()], since, cursor, limit);
  }

  async get(id: string): Promise<PmsApplication | null> {
    this.faults.check("get");
    const a = this.apps.get(id);
    return a ? structuredClone(a) : null;
  }

  async update(id: string, fields: Partial<Record<TwoWayField, string>>): Promise<PmsApplication> {
    this.faults.check("update");
    const a = this.apps.get(id);
    if (!a) throw new ApiError(404, `application ${id} not found`);
    if (fields.phone !== undefined && !isValidPhone(fields.phone)) {
      throw new ApiError(422, `phone "${fields.phone}" is not valid`);
    }
    for (const [k, v] of Object.entries(fields)) {
      if (k !== "firstName" && k !== "lastName" && k !== "phone") throw new ApiError(400, `field ${k} is read-only`);
      a[k] = v;
    }
    a.updatedAt = this.clock.now();
    return structuredClone(a);
  }

  // ---- test / demo helpers (what a leasing agent would do in the PMS UI) ----
  seed(app: Omit<PmsApplication, "updatedAt">): PmsApplication {
    const a = { ...app, updatedAt: this.clock.now() };
    this.apps.set(a.id, a);
    return structuredClone(a);
  }

  edit(id: string, patch: Partial<Omit<PmsApplication, "id" | "updatedAt">>): PmsApplication {
    const a = this.apps.get(id);
    if (!a) throw new Error(`no application ${id}`);
    Object.assign(a, patch, { updatedAt: this.clock.now() });
    return structuredClone(a);
  }

  peek(id: string): PmsApplication | undefined {
    const a = this.apps.get(id);
    return a && structuredClone(a);
  }

  all(): PmsApplication[] {
    return [...this.apps.values()].map((a) => structuredClone(a)).sort((a, b) => a.id.localeCompare(b.id));
  }
}

export class FakeCrm implements CrmApi {
  readonly faults = new Faults();
  private readonly contacts = new Map<string, CrmContact>();
  private readonly clock: Clock;
  private nextId = 9001;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  async listModifiedSince(since: number, cursor: string | null, limit: number): Promise<Page<CrmContact>> {
    this.faults.check("list");
    return keysetPage([...this.contacts.values()].filter((c) => !c.archived), since, cursor, limit);
  }

  async batchRead(ids: string[]): Promise<CrmContact[]> {
    this.faults.check("batchRead");
    if (ids.length > 100) throw new ApiError(400, "batch read is limited to 100 ids");
    return ids
      .map((id) => this.contacts.get(id))
      .filter((c): c is CrmContact => !!c && !c.archived)
      .map((c) => structuredClone(c));
  }

  async searchByEmail(email: string): Promise<CrmContact | null> {
    this.faults.check("search");
    const c = this.findLiveByEmail(email);
    return c ? structuredClone(c) : null;
  }

  async create(properties: Record<string, string>): Promise<CrmContact> {
    this.faults.check("create");
    const existing = this.findLiveByEmail(properties.email ?? "");
    if (existing) throw new ApiError(409, `Contact already exists. Existing ID: ${existing.id}`);
    const c: CrmContact = {
      id: String(this.nextId++),
      properties: { ...properties },
      updatedAt: this.clock.now(),
      archived: false,
    };
    this.contacts.set(c.id, c);
    return structuredClone(c);
  }

  async update(id: string, properties: Record<string, string>): Promise<CrmContact> {
    this.faults.check("update");
    const c = this.contacts.get(id);
    if (!c || c.archived) throw new ApiError(404, `contact ${id} not found`);
    if ("email" in properties && properties.email !== c.properties.email && this.findLiveByEmail(properties.email!)) {
      throw new ApiError(409, "email already in use");
    }
    Object.assign(c.properties, properties);
    c.updatedAt = this.clock.now();
    return structuredClone(c);
  }

  // ---- test / demo helpers (what a sales agent would do in the CRM UI) ----
  seed(properties: Record<string, string | null>): CrmContact {
    const c: CrmContact = { id: String(this.nextId++), properties, updatedAt: this.clock.now(), archived: false };
    this.contacts.set(c.id, c);
    return structuredClone(c);
  }

  edit(id: string, properties: Record<string, string | null>): CrmContact {
    const c = this.contacts.get(id);
    if (!c) throw new Error(`no contact ${id}`);
    Object.assign(c.properties, properties);
    c.updatedAt = this.clock.now();
    return structuredClone(c);
  }

  archive(id: string): void {
    const c = this.contacts.get(id);
    if (!c) throw new Error(`no contact ${id}`);
    c.archived = true;
    c.updatedAt = this.clock.now();
  }

  peek(id: string): CrmContact | undefined {
    const c = this.contacts.get(id);
    return c && structuredClone(c);
  }

  all(): CrmContact[] {
    return [...this.contacts.values()].map((c) => structuredClone(c)).sort((a, b) => Number(a.id) - Number(b.id));
  }

  private findLiveByEmail(email: string): CrmContact | undefined {
    const e = normEmail(email);
    if (!e) return undefined;
    return [...this.contacts.values()].find((c) => !c.archived && normEmail(c.properties.email) === e);
  }
}
