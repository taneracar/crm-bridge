# crm-bridge

Two-way sync between a property-management system (PMS) and a CRM. Think of a rental application in an AppFolio-style PMS and the matching contact in a HubSpot-style CRM. Leasing agents and sales agents both edit records, at different times, in systems that were never designed to talk to each other.

> **Everything here runs against in-memory fakes.** `src/fakes/` holds a fake PMS API and a fake CRM API, plus synthetic seed data (example.com emails, 555-01xx phones). No real AppFolio or HubSpot account is called. The fakes copy the behaviour a sync has to survive: timestamps set by the server, keyset pagination, 409 on a duplicate email, 404 on archived records, field validation, and 429/5xx failures you can inject. No result in this repo comes from a real system.

![Operator UI after the first sync](docs/screenshot.png)

## What it does

- **Identity resolution.** A new application is matched to an existing CRM contact by normalised email, which avoids creating a duplicate. A second application with an email that is already linked goes to a review queue. The bridge does not guess when merging people is ambiguous.
- **Three-way merge per field.** For two-way fields (name, phone) the bridge stores a *baseline*: the value both sides agreed on at the last sync. If only one side changed since then, that change is copied across. If both sides changed to different values, the bridge opens a **conflict**, leaves both values alone, and a person picks one (PMS, CRM, or a value they type).
- **Field ownership.** Rental status, move-in date and unit always flow PMS → CRM. The CRM lifecycle stage comes from the rental status and **only moves forward**, which matches HubSpot's default behaviour: a denied applicant who is already a customer stays a customer.
- **Normalisation before comparison.** `(714) 555-0142`, `+1 714 555 0142` and `714.555.0142` count as the same phone, and `Maya` and ` maya ` count as the same name. Only real changes are written. The bridge never rewrites a value just to reformat it.
- **Incremental, idempotent runs.** Each side has a cursor (highest `updatedAt` seen). Every run re-reads a 5-minute overlap window so it catches records that were committed late. A record whose versions have not moved is skipped. Our own writes come back as an "echo" on the next run, the merge finds nothing to do, and the run after that does not even look at the record.
- **Failure handling.** 429s honour `Retry-After`. 5xx errors back off exponentially with full jitter. Other 4xx errors fail at once. One bad record does not stop the run, and the cursor stays behind it so the next run reads it again. A partial apply (CRM written, PMS failed) heals on the next run because of the three-way merge.
- **Dry run.** Shows the exact plan without writing anything, and the plan matches what a real run then does (tested).
- **Review queue** for cases the bridge refuses to guess at: duplicate applicants, an email that changed on one side, an archived CRM contact, or a CRM value the PMS would reject (an invalid phone).

## Layout

```
src/core/reconcile.ts  pure: three-way merge + per-application plan
src/core/engine.ts     fetch → plan → apply, cursors, retries, conflict resolution
src/core/retry.ts      retry policy (Retry-After, capped exponential backoff, jitter)
src/core/mapping.ts    field map, ownership, lifecycle ladder
src/core/normalize.ts  email / name / phone (E.164) / date normalisers
src/store/store.ts     SQLite (node:sqlite): links + baselines, cursors, conflicts, reviews, run log
src/fakes/             FAKE PMS + CRM APIs, fault injection, synthetic seed
src/server/app.ts      Hono API for the operator UI (+ /api/sim routes that stand in for people)
src/ui/                React operator UI: dry run, run, conflict + review queues, simulate edits
```

## Design decisions

- **Planning is pure, executing is not.** `planForApp` takes the two records and the stored link and returns operations. Property tests run against it directly. The engine only does I/O and bookkeeping.
- **The stored versions are the ones read, not the ones our write produced.** If someone edits a record between our read and our write, the next run still sees a newer `updatedAt` and reconciles it. This costs one extra no-op comparison after each write and closes a lost-update window.
- **Resolving a conflict does not advance versions.** Otherwise an unrelated edit made on the other field in the meantime would be skipped. There is a test for this.
- **CRM-only leads are not pushed into the PMS.** Applications start in the PMS, so the PMS is the system of record for who applied.
- **Bookkeeping in one SQLite transaction** after both systems have accepted the writes. A partial unique index allows only one open conflict per (application, field) and one open review per (application, kind).

## Run it

```bash
npm install
npm run dev        # UI + API on http://localhost:5208 (API mounted inside Vite)
npm test           # Vitest: unit, property, engine, HTTP, UI
npm run e2e        # Playwright, desktop + Pixel 7, axe light/dark
npm run build && npm start   # one Node process serving dist/ + API on :8787
```

Node 22.18+ (built-in `node:sqlite` and TypeScript type stripping).

## How it was tested

- **62 Vitest tests.**
  - Engine scenarios on a manual clock: first sync, adoption, duplicates, echo/idempotency, PMS→CRM and CRM→PMS flows, formatting-only edits, ownership, conflicts and their resolution, convergence when people make the two sides agree, invalid values, email mismatch, archived contacts, 429 + Retry-After, non-retryable 4xx, cursor held behind a failure, partial-apply healing, a 409 race on create that turns into an adopt, late-committed records inside the overlap window, concurrent run refusal.
  - fast-check properties: the merge is idempotent and writes nothing to the side that holds the change. A convergence property runs 150 random interleavings of edits on both systems, rate limits and sync runs. Every record must end up equal on both sides (or hold an open conflict), lifecycle stages must never move backward, and a final run must write nothing.
  - HTTP API tests on the seeded demo, and jsdom tests of the UI with a mocked `fetch`.
- **5 Playwright specs × desktop + Pixel 7 = 10.** These cover the full dry-run → run → resolve → quiet-run flow, a CRM edit flowing into the PMS, a rate-limited run that still finishes, and axe checks in light and dark mode with no horizontal page scroll.
- **Deliberate breaks:** 7 mutations, all caught, all restored. They were: both-sides-changed overwriting instead of opening a conflict, lifecycle moving backward, the cursor skipping past failures, Retry-After ignored, versions hiding later edits, phone formats not normalised, and dry run forgetting planned creates.
- **The e2e tests found two real bugs** that the unit tests had missed:
  - The dry run planned a second "create" for a duplicate applicant that the real run would have sent to review.
  - Records waiting in the review queue were re-planned on every run inside the overlap window.

  Both are fixed and each now has a unit test.

## Honest limits

- **No real AppFolio or HubSpot.** The fakes model their behaviour, but real APIs have more to them: OAuth/private-app tokens, HubSpot's search index lag (seconds), AppFolio's reporting-style API, property-specific required fields. Connecting the real APIs means writing two adapters that implement `PmsApi` / `CrmApi` (`src/core/ports.ts`). You would need a HubSpot private-app token and AppFolio API credentials.
- **No deletes.** An archived CRM contact goes to review. A deleted application is not handled.
- **One contact per application.** A person with two live applications is flagged rather than merged.
- **One process.** The in-run lock is in memory. Running more than one worker would need a lock in the database.
- **Webhooks are not used.** It polls with cursors. Webhooks would cut latency, but the cursor pass would still be needed as the safety net.
- Phone normalisation is US-first. Other countries are recognised only when they start with `+`.
- The UI's `/api/sim` routes exist for the demo and would not ship.
