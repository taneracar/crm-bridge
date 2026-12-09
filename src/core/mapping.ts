import { normDate, normName, normPhone } from "./normalize.ts";
import type { AppStatus, PmsApplication, PmsOwnedField, TwoWayField } from "./types.ts";

/** CRM property name for each canonical field. */
export const CRM_PROP = {
  email: "email",
  firstName: "firstname",
  lastName: "lastname",
  phone: "phone",
  rentalStatus: "rental_status",
  moveInDate: "desired_move_in",
  propertyInterest: "property_interest",
  lifecycleStage: "lifecyclestage",
} as const;

export const TWO_WAY_FIELDS: readonly TwoWayField[] = ["firstName", "lastName", "phone"];
export const PMS_OWNED_FIELDS: readonly PmsOwnedField[] = ["rentalStatus", "moveInDate", "propertyInterest"];

export const NORMALISE: Record<TwoWayField, (v: string | null | undefined) => string> = {
  firstName: normName,
  lastName: normName,
  phone: normPhone,
};

/** HubSpot's default lifecycle order. A stage only ever moves forward. */
export const LIFECYCLE_ORDER = [
  "subscriber",
  "lead",
  "marketingqualifiedlead",
  "salesqualifiedlead",
  "opportunity",
  "customer",
  "evangelist",
] as const;

export function lifecycleRank(stage: string | null | undefined): number {
  return LIFECYCLE_ORDER.indexOf((stage ?? "") as (typeof LIFECYCLE_ORDER)[number]);
}

export function deriveLifecycle(status: AppStatus): string {
  if (status === "lease_signed") return "customer";
  if (status === "approved") return "opportunity";
  return "lead";
}

export function pmsOwnedValue(app: PmsApplication, field: PmsOwnedField): string {
  switch (field) {
    case "rentalStatus":
      return app.status;
    case "moveInDate":
      return app.moveInDate ?? "";
    case "propertyInterest":
      return `${app.propertyId}#${app.unit}`;
  }
}

export function comparePmsOwned(field: PmsOwnedField, a: string | null | undefined, b: string | null | undefined): boolean {
  if (field === "moveInDate") return normDate(a) === normDate(b);
  return (a ?? "") === (b ?? "");
}

/** Full CRM property set for a brand-new contact. */
export function crmPropsForNewContact(app: PmsApplication): Record<string, string> {
  return {
    [CRM_PROP.email]: app.email.trim(),
    [CRM_PROP.firstName]: app.firstName.trim(),
    [CRM_PROP.lastName]: app.lastName.trim(),
    [CRM_PROP.phone]: app.phone.trim(),
    [CRM_PROP.rentalStatus]: app.status,
    [CRM_PROP.moveInDate]: app.moveInDate ?? "",
    [CRM_PROP.propertyInterest]: pmsOwnedValue(app, "propertyInterest"),
    [CRM_PROP.lifecycleStage]: deriveLifecycle(app.status),
  };
}
