// Synthetic demo data. Every name, email (example.com) and phone (555-01xx) is
// made up; nothing here comes from a real CRM or property-management system.

import type { FakeCrm, FakePms } from "./fakeApis.ts";

export function seedDemo(pms: FakePms, crm: FakeCrm): void {
  // CRM first: contacts that already exist before the bridge ever runs.
  crm.seed({
    email: "priya.raman@example.com",
    firstname: "Priya",
    lastname: "Raman",
    phone: "+17145550119",
    lifecyclestage: "salesqualifiedlead",
    hs_lead_status: "IN_PROGRESS",
  });
  crm.seed({
    email: "lena.park@example.com",
    firstname: "Lena",
    lastname: "Park-Kim",
    phone: "",
    lifecyclestage: "lead",
  });
  crm.seed({
    email: "ava.torres@example.com",
    firstname: "Ava",
    lastname: "Torres",
    phone: "(657) 555-0161",
    lifecyclestage: "lead",
    hs_lead_status: "NEW",
  });

  const apps = [
    { id: "A-1001", firstName: "Maya", lastName: "Chen", email: "maya.chen@example.com", phone: "(714) 555-0142", propertyId: "harbor-lofts", unit: "2B", status: "screening", moveInDate: "2027-01-15" },
    { id: "A-1002", firstName: "Daniel", lastName: "Ortiz", email: "daniel.ortiz@example.com", phone: "949-555-0187", propertyId: "mesa-commons", unit: "114", status: "approved", moveInDate: "2027-01-01" },
    { id: "A-1003", firstName: "Priya", lastName: "Raman", email: "PRIYA.RAMAN@example.com", phone: "714.555.0119", propertyId: "bayview-flats", unit: "3C", status: "received", moveInDate: null },
    { id: "A-1004", firstName: "Sam", lastName: "Whitaker", email: "sam.w@example.com", phone: "+1 657 555 0170", propertyId: "harbor-lofts", unit: "5A", status: "lease_signed", moveInDate: "2026-12-20" },
    { id: "A-1005", firstName: "Lena", lastName: "Park", email: "lena.park@example.com", phone: "(949) 555-0133", propertyId: "mesa-commons", unit: "208", status: "denied", moveInDate: null },
    { id: "A-1006", firstName: "Jordan", lastName: "Blake", email: "jordan.blake@example.com", phone: "714-555-0108", propertyId: "bayview-flats", unit: "1A", status: "screening", moveInDate: "2027-02-01" },
    { id: "A-1007", firstName: "Jordan", lastName: "Blake", email: "jordan.blake@example.com", phone: "714-555-0108", propertyId: "mesa-commons", unit: "301", status: "received", moveInDate: "2027-02-01" },
  ] as const;
  for (const a of apps) pms.seed({ ...a });
}
