# WorkRate daily-workflow refinements

Verified on 5 December 2026. This change covers only the Dashboard attention section, local record navigation and responsive Enquiries workspace.

## Relationship audit

- Enquiry-generated quotes are linked by `enquiryId`; their editor route is `/quotes/:enquiryId`.
- Manual quotes use their quote ID at `/quotes/manual/:quoteId`.
- Jobs carry explicit `enquiryId` and/or source `quoteId`; quotes can also carry `jobId`.
- Invoices are document records linked by `jobId`. The Job's explicit source quote provides provenance; legacy enquiry-only Jobs can expose quotes through that same explicit enquiry.
- There is no need to add a new relationship column for these refinements. No name, email or telephone matching is used.
- Local navigation lists all matching documents rather than selecting an arbitrary invoice. A missing collection is reported as unavailable, not as proof that no record exists.
- The existing transactional Quote → Invoice service remains unchanged. Its quote/enquiry locks, ownership checks, duplicate handling and historical finance/branding snapshots are retained.

## Delivered behaviour

- Removed the large Dashboard AI summaries. Added real awaiting-response quote, overdue invoice, new enquiry and outstanding-payment rows, with matching destination filter predicates. Kept metrics, quick actions, schedule, recent enquiries, calls and Ask WorkRate.
- Added a shared linked-record header and compact five-stage lifecycle to Enquiry, both Quote editors, Job and Invoice details. Current records are distinguished. Payment completion uses recorded cash/payment facts; received quote deposits can show partial payment even before an Invoice exists.
- Replaced the default Enquiries board with a desktop one-third inbox/two-thirds detail workspace. Kept the original Pipeline view accessible, including status moves and deletion.
- Added URL-backed inbox search/filters and mobile list/full-screen detail states with Details, Messages, Files and Activity tabs. Kept contact links, measurements/specifications, summaries, messages, actual timelines, attachments, concept visuals, proposals and deposits.
- Added Create Job for unpriced enquiries through the existing tenant-scoped Job endpoint. Priced work retains its existing acceptance/deposit-aware conversion. An existing Job does not prevent starting a missing Quote.
- Accepted Quotes offer Create Invoice through the existing conversion endpoint; linked Invoices are directly reachable. The existing manual-quote Convert to Job action is hidden when a Job is already linked, or link availability cannot be confirmed.

## Checks

### Frontend

- `pnpm --filter @workspace/workrate test`: 148 tests across 20 files passed before the final duplicate-Job-action fix.
- Final fix: `pnpm --filter @workspace/workrate exec vitest run src/lib/quote-job-action.test.ts src/lib/quote-flow.test.ts`: 10 tests passed, including two new duplicate-action/deposit regressions.
- Tests cover attention predicates and rendered Dashboard, the shared rendered record header, explicit navigation in all directions, multiple documents, missing links, actual payment evidence, enquiry filtering/specification and error-aware next actions.
- `pnpm --filter @workspace/workrate run typecheck`: blocked only by the pre-existing `src/components/chat-widget.tsx:188` error: `completed` is missing from the declared SSE event type. The public widget was deliberately not changed.
- `PORT=20493 BASE_PATH=/ NODE_ENV=production pnpm --filter @workspace/workrate run build`: passed after the final source fix. Existing chunk-size/sourcemap warnings remain non-fatal.
- `git diff --check`: passed.

### API, using isolated PostgreSQL fixtures

No API implementation or live database was changed.

- `node artifacts/api-server/test/build-and-run-assistant-tests.mjs`: 30 tests passed, including both quote origins, concurrent retry-safe conversion, source Job/Quote links, tenant denial, line items, VAT/totals, historical branding and received/fixed deposits.
- `pnpm --filter @workspace/api-server run test:manual-quotes`: 13 tests passed.
- `pnpm --filter @workspace/api-server run test:timeline`: 8 tests passed.
- `PORT=8080 BASE_PATH=/api NODE_ENV=production pnpm --filter @workspace/api-server run build`: passed.

### Focused browser check

The normal preview rendered sign-in, not the authenticated application. A single browser pass instead used `artifacts/workrate/test/daily-workflow.html`, a development-only entry rendering the real components against explicitly synthetic, in-memory responses. It intercepts every fetch; unknown requests fail instead of contacting an API. It is not emitted by the production build. Reopen that URL in the Vite server to reset fixtures.

Passed:

- Desktop 1440px inbox/detail; search, New/Qualified/Quoted filters, empty search and clear filters.
- Filter/search persistence when opening an enquiry and returning to its list.
- Contact links, compact attachments, readable measurements, Messages and actual fixture Activity.
- Enquiry → Quote → Invoice → Quote → Job → Enquiry navigation using the actual detail components.
- Manual Quote → Create Invoice → Invoice → source manual Quote/Job, followed by View Invoice rather than another invoice creation action.
- Mobile 390×844 and 320×640: list-only state, full-screen detail, all four tabs, back navigation and no horizontal overflow.

The browser found an existing duplicate Convert to Job action on an already-converted manual Quote. The fix is covered by the focused tests above; the browser was not rerun for this small conditional change. Two fixture-shape issues (line totals and Job financial values) were also corrected in the test entry.

**Limit:** this verifies the rendered frontend with isolated fixtures, not signed-in live data or a real browser-to-database conversion. Transactional conversion and tenant isolation were verified separately through real isolated PostgreSQL tests.

## Production blockers and release boundary

- Production is reported to lack `jobs.owner_user_id` and still require `jobs.enquiry_id`. Repository definitions and passing fixture tests do not establish the live schema. This request did not authorize repair SQL, migration execution, ownership backfills or marking a legacy migration as applied. None was performed.
- Authenticated production desktop/mobile journeys remain unverified. They require approved live access and resolution of the separately identified Jobs schema incompatibility; no production test records were written.
- No authentication, storage, provider configuration, secrets, Cloud Run/Cloud Build, `.replit`, package manager, app shell, global theme, public page or WorkRate Mobile changes were made.
- No Replit Publish or deployment action was used.

## Scoped commits for `workrate-manager/main`

Local and remote histories had diverged, while their application source matched. Only the scoped commits were replayed on top of the existing remote main, avoiding unrelated local configuration and history changes. No force push is required.

| Commit | Change |
| --- | --- |
| `34b82f2` | Dashboard attention rows and destination filters |
| `de00d11` | Shared record links and compact lifecycle |
| `559e6c2` | Responsive Enquiries inbox and preserved operations |
| `abda469` | Dashboard rendering regression and isolated browser entry |
| `9dfb3ad` | Recorded deposits and Quote creation after unpriced Job setup |
| `2a3e008` | Hide duplicate manual-Quote Job creation |
