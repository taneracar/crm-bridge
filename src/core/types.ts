// Shared shapes for both sides of the sync and the canonical model in between.

export type AppStatus = "received" | "screening" | "approved" | "denied" | "lease_signed";

/** A rental application in the property-management system (PMS side, AppFolio-shaped). */
export interface PmsApplication {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  propertyId: string;
  unit: string;
  status: AppStatus;
  moveInDate: string | null; // YYYY-MM-DD
  updatedAt: number; // epoch ms, set by the PMS on every write
}

/** A contact in the CRM (HubSpot-shaped: string properties, archived flag). */
export interface CrmContact {
  id: string;
  properties: Record<string, string | null>;
  updatedAt: number;
  archived: boolean;
}

/** Fields the two systems share, in the bridge's own names. */
export type TwoWayField = "firstName" | "lastName" | "phone";
export type PmsOwnedField = "rentalStatus" | "moveInDate" | "propertyInterest";
export type CanonicalField = TwoWayField | PmsOwnedField | "email" | "lifecycleStage";

/** Values both sides agreed on after the last successful sync of a link (normalised). */
export type Baseline = Record<TwoWayField, string>;

export interface Link {
  appId: string;
  contactId: string;
  baseline: Baseline;
  pmsVersion: number; // app.updatedAt we last reconciled
  crmVersion: number; // contact.updatedAt after our last write / read
}

export interface ConflictRecord {
  id: number;
  appId: string;
  contactId: string;
  field: TwoWayField;
  base: string;
  pms: string;
  crm: string;
  status: "open" | "resolved";
  resolution: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface ReviewRecord {
  id: number;
  appId: string;
  kind: "email_mismatch" | "duplicate_applicant" | "contact_archived";
  detail: string;
  status: "open" | "dismissed";
  createdAt: number;
}

export type OpKind =
  | "crm.create"
  | "crm.adopt"
  | "crm.update"
  | "pms.update"
  | "conflict"
  | "review"
  | "skip";

export interface PlannedOp {
  appId: string;
  kind: OpKind;
  contactId?: string;
  /** For crm.* ops: CRM property names. For pms.update: PMS field names. */
  changes?: Record<string, string>;
  field?: TwoWayField;
  note?: string;
}

export interface RunStats {
  scanned: number;
  created: number;
  adopted: number;
  crmUpdates: number;
  pmsUpdates: number;
  conflicts: number;
  reviews: number;
  unchanged: number;
  failed: number;
  retries: number;
}

export interface RunResult {
  runId: number;
  dryRun: boolean;
  startedAt: number;
  finishedAt: number;
  ops: (PlannedOp & { status: "planned" | "applied" | "failed"; error?: string })[];
  stats: RunStats;
  cursorBefore: { pms: number; crm: number };
  cursorAfter: { pms: number; crm: number };
}
