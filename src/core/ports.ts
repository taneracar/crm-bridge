import type { CrmContact, PmsApplication, TwoWayField } from "./types.ts";

export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page, or null at the end. */
  next: string | null;
}

/** What the bridge needs from the property-management system. */
export interface PmsApi {
  listModifiedSince(since: number, cursor: string | null, limit: number): Promise<Page<PmsApplication>>;
  get(id: string): Promise<PmsApplication | null>;
  update(id: string, fields: Partial<Record<TwoWayField, string>>): Promise<PmsApplication>;
}

/** What the bridge needs from the CRM. */
export interface CrmApi {
  listModifiedSince(since: number, cursor: string | null, limit: number): Promise<Page<CrmContact>>;
  /** Live (not archived) contacts by id; missing or archived ids are left out. */
  batchRead(ids: string[]): Promise<CrmContact[]>;
  /** Live contact with this email (case-insensitive), or null. */
  searchByEmail(email: string): Promise<CrmContact | null>;
  /** 409 if a live contact already has this email. */
  create(properties: Record<string, string>): Promise<CrmContact>;
  /** 404 if the contact is missing or archived. */
  update(id: string, properties: Record<string, string>): Promise<CrmContact>;
}
