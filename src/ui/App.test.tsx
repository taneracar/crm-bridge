// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";

const state = {
  pms: [{ id: "A-1005", firstName: "Lena", lastName: "Park", email: "lena@example.com", phone: "(949) 555-0133", propertyId: "m", unit: "2", status: "denied", moveInDate: null, updatedAt: 1 }],
  crm: [{ id: "9002", properties: { firstname: "Lena", lastname: "Park-Kim", email: "lena@example.com", phone: "(949) 555-0133", lifecyclestage: "lead" }, updatedAt: 1, archived: false }],
  links: [{ appId: "A-1005", contactId: "9002", baseline: { firstName: "lena", lastName: "", phone: "+19495550133" }, pmsVersion: 1, crmVersion: 1 }],
  conflicts: [{ id: 7, appId: "A-1005", contactId: "9002", field: "lastName", base: "", pms: "Park", crm: "Park-Kim", status: "open", resolution: null, createdAt: 1, resolvedAt: null }],
  reviews: [{ id: 3, appId: "A-1007", kind: "duplicate_applicant", detail: "email already linked" }],
  runs: [],
  cursors: { pms: 0, crm: 0 },
  faults: { rateLimitEvery: 0 },
};

function mockFetch(handlers: Record<string, (body: unknown) => { status?: number; json: unknown }>) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      const h = handlers[url] ?? (() => ({ json: state }));
      const { status = 200, json } = h(body);
      return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("shows the conflict with all three values and resolves it with Keep CRM", async () => {
    const calls = mockFetch({ "/api/conflicts/7/resolve": () => ({ json: { ok: true } }) });
    render(<App />);
    const card = await screen.findByRole("listitem", { name: "A-1005 Last name conflict" });
    expect(within(card).getByText("Park")).toBeInTheDocument();
    expect(within(card).getByText("Park-Kim")).toBeInTheDocument();
    expect(within(card).getByText("(none)")).toBeInTheDocument();
    await userEvent.click(within(card).getByRole("button", { name: "Keep CRM" }));
    expect(calls.find((c) => c.url === "/api/conflicts/7/resolve")?.body).toEqual({ choice: "crm" });
    expect(await screen.findByRole("status")).toHaveTextContent("A-1005: kept the CRM last name.");
  });

  it("shows API errors in an alert instead of failing silently", async () => {
    mockFetch({ "/api/conflicts/7/resolve": () => ({ status: 422, json: { error: 'phone "x" is not valid' } }) });
    render(<App />);
    const card = await screen.findByRole("listitem", { name: "A-1005 Last name conflict" });
    await userEvent.type(within(card).getByLabelText("Other value for A-1005 Last name"), "x");
    await userEvent.click(within(card).getByRole("button", { name: "Use this" }));
    expect(await screen.findByRole("alert")).toHaveTextContent('phone "x" is not valid');
  });

  it("runs a dry run and renders the plan and totals", async () => {
    mockFetch({
      "/api/sync": (body) => ({
        json: {
          runId: 1,
          dryRun: (body as { dryRun: boolean }).dryRun,
          startedAt: 0,
          finishedAt: 0,
          ops: [{ appId: "A-1001", kind: "crm.create", changes: { email: "m@example.com" }, status: "planned" }],
          stats: { scanned: 1, created: 1, adopted: 0, crmUpdates: 0, pmsUpdates: 0, conflicts: 0, reviews: 0, unchanged: 0, failed: 0, retries: 0 },
          cursorBefore: { pms: 0, crm: 0 },
          cursorAfter: { pms: 0, crm: 0 },
        },
      }),
    });
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "Preview sync (dry run)" }));
    expect(await screen.findByRole("heading", { name: "Dry-run plan #1" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Create contact" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Dry run planned: 1 created");
  });
});
