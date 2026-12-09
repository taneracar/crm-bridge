import { useCallback, useEffect, useId, useState } from "react";
import type { RunResult } from "../core/types.ts";
import { type BridgeState, api } from "./api.ts";

const OP_LABEL: Record<string, string> = {
  "crm.create": "Create contact",
  "crm.adopt": "Link existing contact",
  "crm.update": "Update CRM",
  "pms.update": "Update PMS",
  conflict: "Conflict",
  review: "Needs review",
  skip: "No change",
};

const FIELD_LABEL: Record<string, string> = { firstName: "First name", lastName: "Last name", phone: "Phone" };

export function App() {
  const [state, setState] = useState<BridgeState | null>(null);
  const [lastRun, setLastRun] = useState<RunResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      setState(await api.state());
    } catch (e) {
      setError(errText(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function act(fn: () => Promise<string | void>) {
    setBusy(true);
    setError("");
    try {
      const msg = await fn();
      if (msg) setMessage(msg);
      await refresh();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const sync = (dryRun: boolean) =>
    act(async () => {
      const r = await api.sync(dryRun);
      setLastRun(r);
      const s = r.stats;
      return `${dryRun ? "Dry run planned" : "Sync finished"}: ${s.created} created, ${s.adopted} linked, ${s.crmUpdates} CRM updates, ${s.pmsUpdates} PMS updates, ${s.conflicts} conflicts, ${s.reviews} reviews, ${s.failed} failed, ${s.retries} retries.`;
    });

  return (
    <div className="shell">
      <header className="top">
        <div>
          <h1>crm-bridge</h1>
          <p className="sub">Two-way sync between a property-management system and a CRM</p>
        </div>
        <p className="badge" role="note">
          Fake PMS + fake CRM, synthetic data. No real system is called.
        </p>
      </header>

      <section className="toolbar" aria-label="Sync controls">
        <button type="button" className="secondary" disabled={busy} onClick={() => void sync(true)}>
          Preview sync (dry run)
        </button>
        <button type="button" disabled={busy} onClick={() => void sync(false)}>
          Run sync
        </button>
        <label className="inline">
          CRM/PMS rate limit
          <select
            value={state?.faults.rateLimitEvery ?? 0}
            disabled={busy}
            onChange={(e) => void act(async () => void (await api.faults(Number(e.target.value))))}
          >
            <option value={0}>off</option>
            <option value={3}>429 on every 3rd call</option>
            <option value={2}>429 on every 2nd call</option>
          </select>
        </label>
        <button
          type="button"
          className="ghost"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await api.reset();
              setLastRun(null);
              return "Demo data reset.";
            })
          }
        >
          Reset demo
        </button>
      </section>

      <div className="status" role="status" aria-live="polite">
        {message}
      </div>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}

      {lastRun && <RunPanel run={lastRun} />}

      <div className="grid">
        <ConflictQueue state={state} busy={busy} act={act} />
        <ReviewQueue state={state} busy={busy} act={act} />
      </div>

      <SimulateEdit state={state} busy={busy} act={act} />

      <div className="grid">
        <PmsTable state={state} />
        <CrmTable state={state} />
      </div>

      <RunHistory state={state} />
    </div>
  );
}

type Act = (fn: () => Promise<string | void>) => Promise<void>;

function RunPanel({ run }: { run: RunResult }) {
  const s = run.stats;
  const chips: [string, number][] = [
    ["scanned", s.scanned],
    ["created", s.created],
    ["linked", s.adopted],
    ["CRM updates", s.crmUpdates],
    ["PMS updates", s.pmsUpdates],
    ["conflicts", s.conflicts],
    ["reviews", s.reviews],
    ["failed", s.failed],
    ["retries", s.retries],
  ];
  return (
    <section className="card" aria-labelledby="run-h">
      <h2 id="run-h">
        {run.dryRun ? "Dry-run plan" : "Last run"} #{run.runId}
      </h2>
      <ul className="chips" aria-label="Run totals">
        {chips.map(([k, v]) => (
          <li key={k} className={k === "failed" && v > 0 ? "bad" : k === "conflicts" && v > 0 ? "warn" : ""}>
            <strong>{v}</strong> {k}
          </li>
        ))}
      </ul>
      {run.ops.length === 0 ? (
        <p className="muted">Nothing changed since the last run.</p>
      ) : (
        <div className="scroll" tabIndex={0} role="region" aria-label="Operations table">
          <table>
            <caption className="sr-only">Operations in this run</caption>
            <thead>
              <tr>
                <th scope="col">Application</th>
                <th scope="col">Operation</th>
                <th scope="col">Details</th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {run.ops.map((o, i) => (
                <tr key={i}>
                  <td>{o.appId}</td>
                  <td>{OP_LABEL[o.kind] ?? o.kind}</td>
                  <td className="details">
                    {o.changes && Object.keys(o.changes).length > 0
                      ? Object.entries(o.changes)
                          .map(([k, v]) => `${k} = ${v === "" ? "(blank)" : v}`)
                          .join(", ")
                      : (o.error ?? o.note ?? "")}
                  </td>
                  <td>
                    <span className={`pill ${o.status}`}>{o.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ConflictQueue({ state, busy, act }: { state: BridgeState | null; busy: boolean; act: Act }) {
  const conflicts = state?.conflicts ?? [];
  return (
    <section className="card" aria-labelledby="conf-h">
      <h2 id="conf-h">
        Conflicts <span className="count">{conflicts.length}</span>
      </h2>
      <p className="muted">Both systems changed the same field since the last sync. The bridge leaves both values alone until a person picks one.</p>
      {conflicts.length === 0 ? (
        <p className="empty">No open conflicts.</p>
      ) : (
        <ul className="stack">
          {conflicts.map((c) => (
            <ConflictCard key={c.id} c={c} busy={busy} act={act} />
          ))}
        </ul>
      )}
    </section>
  );
}

function ConflictCard({ c, busy, act }: { c: BridgeState["conflicts"][number]; busy: boolean; act: Act }) {
  const [custom, setCustom] = useState("");
  const id = useId();
  const label = FIELD_LABEL[c.field] ?? c.field;
  return (
    <li className="conflict" aria-label={`${c.appId} ${label} conflict`}>
      <p className="conflict-title">
        <strong>{c.appId}</strong> · {label}
      </p>
      <dl className="values">
        <div>
          <dt>Last agreed</dt>
          <dd>{c.base || "(none)"}</dd>
        </div>
        <div>
          <dt>PMS</dt>
          <dd>{c.pms || "(blank)"}</dd>
        </div>
        <div>
          <dt>CRM</dt>
          <dd>{c.crm || "(blank)"}</dd>
        </div>
      </dl>
      <div className="row">
        <button type="button" disabled={busy} onClick={() => void act(async () => (await api.resolve(c.id, "pms"), `${c.appId}: kept the PMS ${label.toLowerCase()}.`))}>
          Keep PMS
        </button>
        <button type="button" disabled={busy} onClick={() => void act(async () => (await api.resolve(c.id, "crm"), `${c.appId}: kept the CRM ${label.toLowerCase()}.`))}>
          Keep CRM
        </button>
      </div>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (custom.trim()) void act(async () => (await api.resolve(c.id, "custom", custom), `${c.appId}: set ${label.toLowerCase()} on both sides.`));
        }}
      >
        <label htmlFor={id} className="sr-only">
          Other value for {c.appId} {label}
        </label>
        <input id={id} value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Other value" />
        <button type="submit" className="secondary" disabled={busy || !custom.trim()}>
          Use this
        </button>
      </form>
    </li>
  );
}

function ReviewQueue({ state, busy, act }: { state: BridgeState | null; busy: boolean; act: Act }) {
  const reviews = state?.reviews ?? [];
  return (
    <section className="card" aria-labelledby="rev-h">
      <h2 id="rev-h">
        Needs review <span className="count">{reviews.length}</span>
      </h2>
      <p className="muted">Identity questions the bridge will not guess at: duplicate applicants, changed emails, archived contacts, values one side would reject.</p>
      {reviews.length === 0 ? (
        <p className="empty">Nothing waiting.</p>
      ) : (
        <ul className="stack">
          {reviews.map((r) => (
            <li key={r.id} className="review">
              <p>
                <strong>{r.appId}</strong> · <span className="kind">{r.kind.replaceAll("_", " ")}</span>
              </p>
              <p className="muted">{r.detail}</p>
              <button type="button" className="ghost" disabled={busy} onClick={() => void act(async () => (await api.dismiss(r.id), "Review dismissed."))}>
                Dismiss {r.appId} {r.kind.replaceAll("_", " ")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const PMS_FIELDS = ["firstName", "lastName", "phone", "email", "status", "moveInDate"];
const CRM_FIELDS = ["firstname", "lastname", "phone", "email", "rental_status", "lifecyclestage"];

function SimulateEdit({ state, busy, act }: { state: BridgeState | null; busy: boolean; act: Act }) {
  const [system, setSystem] = useState<"pms" | "crm">("crm");
  const [record, setRecord] = useState("");
  const [field, setField] = useState("phone");
  const [value, setValue] = useState("");
  const records =
    system === "pms"
      ? (state?.pms ?? []).map((a) => ({ id: a.id, label: `${a.id} · ${a.firstName} ${a.lastName}` }))
      : (state?.crm ?? []).filter((c) => !c.archived).map((c) => ({ id: c.id, label: `#${c.id} · ${c.properties.firstname ?? ""} ${c.properties.lastname ?? ""}` }));
  const fields = system === "pms" ? PMS_FIELDS : CRM_FIELDS;
  const chosen = records.some((r) => r.id === record) ? record : (records[0]?.id ?? "");
  const chosenField = fields.includes(field) ? field : fields[0]!;

  return (
    <section className="card" aria-labelledby="sim-h">
      <h2 id="sim-h">Simulate an edit</h2>
      <p className="muted">Stands in for a leasing agent (PMS) or a sales agent (CRM) changing a record between syncs.</p>
      <form
        className="sim"
        onSubmit={(e) => {
          e.preventDefault();
          if (!chosen) return;
          void act(async () => {
            if (system === "pms") await api.editPms(chosen, { [chosenField]: value });
            else await api.editCrm(chosen, { [chosenField]: value });
            return `Edited ${system.toUpperCase()} ${chosen}: ${chosenField} = ${value || "(blank)"}.`;
          });
        }}
      >
        <label>
          System
          <select value={system} onChange={(e) => setSystem(e.target.value as "pms" | "crm")}>
            <option value="crm">CRM</option>
            <option value="pms">PMS</option>
          </select>
        </label>
        <label>
          Record
          <select value={chosen} onChange={(e) => setRecord(e.target.value)}>
            {records.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Field
          <select value={chosenField} onChange={(e) => setField(e.target.value)}>
            {fields.map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        </label>
        <label>
          New value
          <input value={value} onChange={(e) => setValue(e.target.value)} />
        </label>
        <button type="submit" className="secondary" disabled={busy || !chosen}>
          Apply edit
        </button>
      </form>
    </section>
  );
}

function PmsTable({ state }: { state: BridgeState | null }) {
  const linkByApp = new Map((state?.links ?? []).map((l) => [l.appId, l.contactId]));
  return (
    <section className="card" aria-labelledby="pms-h">
      <h2 id="pms-h">PMS applications</h2>
      <div className="scroll" tabIndex={0} role="region" aria-label="PMS applications table">
        <table>
          <caption className="sr-only">Rental applications in the property-management system</caption>
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Name</th>
              <th scope="col">Phone</th>
              <th scope="col">Status</th>
              <th scope="col">CRM link</th>
            </tr>
          </thead>
          <tbody>
            {(state?.pms ?? []).map((a) => (
              <tr key={a.id}>
                <td>{a.id}</td>
                <td>
                  {a.firstName} {a.lastName}
                  <span className="email">{a.email}</span>
                </td>
                <td className="nowrap">{a.phone}</td>
                <td>{a.status.replace("_", " ")}</td>
                <td>{linkByApp.has(a.id) ? `#${linkByApp.get(a.id)}` : <span className="muted">not linked</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CrmTable({ state }: { state: BridgeState | null }) {
  const linked = new Set((state?.links ?? []).map((l) => l.contactId));
  return (
    <section className="card" aria-labelledby="crm-h">
      <h2 id="crm-h">CRM contacts</h2>
      <div className="scroll" tabIndex={0} role="region" aria-label="CRM contacts table">
        <table>
          <caption className="sr-only">Contacts in the CRM</caption>
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Name</th>
              <th scope="col">Phone</th>
              <th scope="col">Rental status</th>
              <th scope="col">Lifecycle</th>
            </tr>
          </thead>
          <tbody>
            {(state?.crm ?? []).map((c) => (
              <tr key={c.id} className={c.archived ? "archived" : ""}>
                <td>
                  #{c.id}
                  {!linked.has(c.id) && <span className="email">CRM only</span>}
                </td>
                <td>
                  {c.properties.firstname} {c.properties.lastname}
                  <span className="email">{c.properties.email}</span>
                </td>
                <td className="nowrap">{c.properties.phone || <span className="muted">(blank)</span>}</td>
                <td>{c.properties.rental_status?.replace("_", " ") ?? <span className="muted">n/a</span>}</td>
                <td>{c.archived ? "archived" : c.properties.lifecyclestage}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function RunHistory({ state }: { state: BridgeState | null }) {
  const runs = state?.runs ?? [];
  return (
    <section className="card" aria-labelledby="hist-h">
      <h2 id="hist-h">Run history</h2>
      {runs.length === 0 ? (
        <p className="empty">No runs yet. Start with a dry run to see the plan.</p>
      ) : (
        <ol className="history">
          {runs.map((r) => (
            <li key={r.id}>
              <strong>#{r.id}</strong> {r.dryRun ? "dry run" : "sync"} · {new Date(r.startedAt).toLocaleTimeString()} ·{" "}
              {r.stats
                ? `${r.stats.created + r.stats.adopted + r.stats.crmUpdates + r.stats.pmsUpdates} writes, ${r.stats.conflicts} conflicts, ${r.stats.failed} failed, ${r.stats.retries} retries`
                : "running"}
            </li>
          ))}
        </ol>
      )}
      {state && (
        <p className="muted small">
          Cursors: PMS {state.cursors.pms ? new Date(state.cursors.pms).toLocaleTimeString() : "start"}, CRM{" "}
          {state.cursors.crm ? new Date(state.cursors.crm).toLocaleTimeString() : "start"} (each run re-reads 5 minutes before the cursor).
        </p>
      )}
    </section>
  );
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
