import { isValidPhone, normEmail } from "./normalize.ts";
import {
  CRM_PROP,
  NORMALISE,
  PMS_OWNED_FIELDS,
  TWO_WAY_FIELDS,
  comparePmsOwned,
  crmPropsForNewContact,
  deriveLifecycle,
  lifecycleRank,
  pmsOwnedValue,
} from "./mapping.ts";
import type { Baseline, CrmContact, Link, PlannedOp, PmsApplication, TwoWayField } from "./types.ts";

export interface FieldConflict {
  field: TwoWayField;
  base: string;
  pms: string;
  crm: string;
}

export interface Reconciled {
  /** CRM property name → value to write. */
  crmPatch: Record<string, string>;
  /** PMS field name → value to write. */
  pmsPatch: Partial<Record<TwoWayField, string>>;
  conflicts: FieldConflict[];
  /** Values that cannot be written to the other side as they are. */
  rejected: { field: TwoWayField; value: string; reason: string }[];
  nextBaseline: Baseline;
}

/**
 * Three-way merge of one application and its CRM contact.
 *
 * Two-way fields (name, phone) compare each side with the baseline (what both
 * sides agreed on last time): only one side changed → copy it across; both
 * changed to different values → conflict for a person, field left alone.
 * With no baseline (a contact adopted by email), blanks are filled from the
 * other side and any real disagreement is a conflict.
 *
 * PMS-owned fields (rental status, move-in date, unit) always flow PMS → CRM.
 * Lifecycle stage is derived from the rental status and only moves forward.
 */
export function reconcile(app: PmsApplication, contact: CrmContact, baseline: Baseline | null): Reconciled {
  const out: Reconciled = {
    crmPatch: {},
    pmsPatch: {},
    conflicts: [],
    rejected: [],
    nextBaseline: { firstName: "", lastName: "", phone: "" },
  };

  for (const f of TWO_WAY_FIELDS) {
    const norm = NORMALISE[f];
    const pRaw = app[f] ?? "";
    const cRaw = contact.properties[CRM_PROP[f]] ?? "";
    const p = norm(pRaw);
    const c = norm(cRaw);
    const b = baseline ? baseline[f] : null;

    if (p === c) {
      out.nextBaseline[f] = p;
      continue;
    }

    let take: "pms" | "crm" | "conflict";
    if (b === null) {
      take = c === "" ? "pms" : p === "" ? "crm" : "conflict";
    } else {
      const pChanged = p !== b;
      const cChanged = c !== b;
      take = pChanged && !cChanged ? "pms" : cChanged && !pChanged ? "crm" : "conflict";
    }

    if (take === "pms") {
      out.crmPatch[CRM_PROP[f]] = pRaw.trim();
      out.nextBaseline[f] = p;
    } else if (take === "crm") {
      if (f === "phone" && !isValidPhone(cRaw)) {
        // The PMS validates phones and would reject this; a person has to fix it in the CRM.
        out.rejected.push({ field: f, value: cRaw, reason: "not a valid US/E.164 phone number" });
        out.nextBaseline[f] = b ?? "";
      } else {
        out.pmsPatch[f] = cRaw.trim();
        out.nextBaseline[f] = c;
      }
    } else {
      out.conflicts.push({ field: f, base: b ?? "", pms: pRaw.trim(), crm: cRaw.trim() });
      out.nextBaseline[f] = b ?? "";
    }
  }

  for (const f of PMS_OWNED_FIELDS) {
    const want = pmsOwnedValue(app, f);
    const have = contact.properties[CRM_PROP[f]];
    if (!comparePmsOwned(f, want, have)) out.crmPatch[CRM_PROP[f]] = want;
  }

  const stage = deriveLifecycle(app.status);
  if (lifecycleRank(stage) > lifecycleRank(contact.properties[CRM_PROP.lifecycleStage])) {
    out.crmPatch[CRM_PROP.lifecycleStage] = stage;
  }

  return out;
}

export interface PlanInput {
  app: PmsApplication;
  link: Link | null;
  /** The linked contact (by id) or null if it is gone. Only read when link is set. */
  linkedContact: CrmContact | null;
  /** A live contact with the same email, for unlinked applications. */
  emailMatch: CrmContact | null;
  /** If emailMatch is already linked to a different application, that app's id. */
  emailMatchLinkedTo: string | null;
}

export interface AppPlan {
  ops: PlannedOp[];
  conflicts: FieldConflict[];
  /** Baseline to store once every op for this application has been applied. */
  nextBaseline: Baseline | null;
}

/** Pure planning step for one application. The engine executes the result. */
export function planForApp(input: PlanInput): AppPlan {
  const { app, link } = input;

  if (link) {
    const contact = input.linkedContact;
    if (!contact || contact.archived) {
      return review(app.id, "contact_archived", `CRM contact ${link.contactId} was deleted or archived`);
    }
    if (normEmail(contact.properties[CRM_PROP.email]) !== normEmail(app.email)) {
      // Never write across a link whose identity is in doubt.
      return review(
        app.id,
        "email_mismatch",
        `PMS email ${app.email} vs CRM email ${contact.properties[CRM_PROP.email] ?? "(none)"}`,
      );
    }
    return fromReconciled(app.id, contact.id, reconcile(app, contact, link.baseline), "crm.update");
  }

  const match = input.emailMatch;
  if (match && !match.archived) {
    if (input.emailMatchLinkedTo && input.emailMatchLinkedTo !== app.id) {
      return review(
        app.id,
        "duplicate_applicant",
        `email ${app.email} already belongs to contact ${match.id}, linked to application ${input.emailMatchLinkedTo}`,
      );
    }
    return fromReconciled(app.id, match.id, reconcile(app, match, null), "crm.adopt");
  }

  return {
    ops: [{ appId: app.id, kind: "crm.create", changes: crmPropsForNewContact(app) }],
    conflicts: [],
    nextBaseline: {
      firstName: NORMALISE.firstName(app.firstName),
      lastName: NORMALISE.lastName(app.lastName),
      phone: NORMALISE.phone(app.phone),
    },
  };
}

function review(appId: string, kind: string, note: string): AppPlan {
  return { ops: [{ appId, kind: "review", note: `${kind}: ${note}` }], conflicts: [], nextBaseline: null };
}

function fromReconciled(appId: string, contactId: string, r: Reconciled, crmKind: "crm.update" | "crm.adopt"): AppPlan {
  const ops: PlannedOp[] = [];
  if (crmKind === "crm.adopt") ops.push({ appId, contactId, kind: "crm.adopt", changes: r.crmPatch });
  else if (Object.keys(r.crmPatch).length) ops.push({ appId, contactId, kind: "crm.update", changes: r.crmPatch });
  if (Object.keys(r.pmsPatch).length) {
    ops.push({ appId, contactId, kind: "pms.update", changes: r.pmsPatch as Record<string, string> });
  }
  for (const c of r.conflicts) {
    ops.push({ appId, contactId, kind: "conflict", field: c.field, note: `PMS "${c.pms}" vs CRM "${c.crm}"` });
  }
  for (const x of r.rejected) {
    ops.push({ appId, contactId, kind: "review", field: x.field, note: `invalid_value: CRM ${x.field} "${x.value}" is ${x.reason}` });
  }
  if (!ops.length) ops.push({ appId, contactId, kind: "skip", note: "already in sync" });
  return { ops, conflicts: r.conflicts, nextBaseline: r.nextBaseline };
}
