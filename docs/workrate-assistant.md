# WorkRate Assistant — first release

## Scope

The authenticated website has one persistent Ask WorkRate capture/review panel.
It survives navigation between existing app pages, with server-persisted sessions.
No other page layouts, invoice documents, colour tokens or shared styles change.
Customer details continue to be snapshots on enquiries, quotes and jobs; this
release does not introduce a second customer master or a new quote type.

Available tools:

- Search customer snapshots; read/update enquiry customer details; create enquiries.
- Create standalone manual draft quotes, edit draft details and item lists.
- Create/update unsent, unpaid draft invoices using the existing document fields,
  invoice numbering, line-item calculations and percentage deposit schedule.
- Read quotes, jobs, invoices, recent schedule information and basic invoice totals.
- Add job notes and explicitly approved labour, material and other direct costs.
- Draft payment reminder text without sending it.

Sending/issuing documents or customer messages, deleting records, updating issued or paid invoices
or payments, changing schedules, converting records and submitting HMRC data are
**not executable assistant tools** in this release. Use the existing record editor
for these workflows. Job-margin reporting is not inferred from quote allowances.

## Approval and capture

The mobile-first interface uses an editable note, a Quotes/Enquiries/Invoices
destination picker and Save, not a chat-send composer. Recording only transcribes
into the note; it cannot change business records. The first Save prepares a
proposal and opens its values for review; Save again explicitly approves it.
Changing the note, destination or record requires a fresh proposal.

Every business-record mutation is a persisted proposal with inspectable values and
approval/edit/cancel controls. The server validates the final approved payload,
owner, record version and document state again. A changed record invalidates an old
proposal rather than silently overwriting newer edits.

The legacy API draft-capture endpoint remains an explicit per-conversation opt-in.
The capture/review UI does not enable it, and requests with `saveMode` disable
legacy autosave before preparing a proposal. The server also enforces that the
proposed write belongs to the selected destination. Only creation of one manual
draft and subsequent updates to that same unsent draft can autosave. Other
actions still require approval. A sent/accepted quote cannot be edited through
the assistant. Corrections to measurements replace the same label, preserving
the supplied unit; a correction may reuse an existing unit, never invent one.
Unverifiable dimensions should remain raw notes until clarified.

Unpriced draft rows use the manual editor's supported zero-price draft value,
clearly labelled unpriced in assumptions, not represented as a confirmed free
price. The existing manual editor defaults (20% VAT, no deposit) are provisional
draft settings that must be confirmed before issuing.

## Voice

The browser records short user-controlled clips; audio is posted to the
authenticated backend for OpenAI transcription. No browser API keys, public audio
URLs or storage objects are created. Recording permission errors offer text input.
The UI always appends stopped clips to the editable transcript for review before
Save, including sessions that had legacy API capture enabled. Raw audio is not retained.

## Persistence, retries and audit

`assistant_sessions` stores owner/company-scoped conversation and proposal state.
The existing quote is the business source of truth, including structured capture
measurements nested inside `manualQuoteDetails` in its existing metadata.
Capture metadata must never count as an issued business-branding snapshot.

`assistant_actions` records actor, tool, affected record, approval, outcome and time.
Operational logs exclude transcripts, SQL values and raw provider bodies.
Conversation history itself is tenant-private business data.

Session creation, message retries, transcription retries and action approvals use
stable request IDs. Business writes and their session/audit updates share a
PostgreSQL transaction; concurrent approvals execute once. The provider attempt
is durably reserved first. An interrupted attempt is not blindly repeated: reload
the saved conversation, or edit/resend a failed turn as a new request.

The existing subscription authorization must allow the owner. All assistant
provider work also has an atomic safety cap of **100 text/audio requests per owner
per UTC day**, across sessions and replicas. Failed or interrupted attempts consume
the cap too. This is a safety ceiling, not a new paid allowance or billing plan.
No billing catalog, Stripe setup or existing allowances are changed.

## Required database setup — not automatic

The additive SQL is `scripts/sql/workrate-assistant.sql`. It creates only the two
assistant tables and their indexes; it does not change existing business tables,
environment markers, storage, secrets or callbacks.

1. Review the SQL and take an appropriate backup of the **existing Cloud Run
   production database**.
2. Independently verify the selected database and immutable production marker.
   Do not use the Replit shell's default database as a substitute.
3. An authorized database operator applies the reviewed SQL to that existing
   database using their usual secure SQL console. Do not paste credentials in chat.
4. Verify both assistant tables and indexes exist, and the environment marker is
   unchanged.
5. Only then push the reviewed feature commit to `workrate-manager/main`, allowing
   the existing GitHub-connected Cloud Build process to run.
6. Confirm Cloud Build success and `/api/runtime-config` reports that commit.
   Sign in and check one synthetic draft through the normal assistant UI before
   relying on on-site capture.

This migration is **not run at startup or build**. If it has not been applied,
assistant endpoints return a safe 503 with a reference; normal WorkRate routes
remain unchanged. A serving commit alone is not proof that the assistant is ready.

Rollback: return traffic to the prior Cloud Run revision using the existing
operational process. Leave the additive tables intact to retain captured history;
do not drop tables as an application rollback.

## Validation

```sh
node artifacts/api-server/test/build-and-run-assistant-tests.mjs
pnpm --filter @workspace/api-server run test:manual-quotes
pnpm --filter @workspace/api-server run test:invoice-pdf
pnpm --filter @workspace/api-server run test:job-cost-evidence
pnpm --filter @workspace/api-server run test:billing
pnpm --filter @workspace/workrate test
pnpm --filter @workspace/api-server run typecheck
pnpm --filter @workspace/workrate run typecheck
pnpm --filter @workspace/workrate run build
pnpm --filter @workspace/api-server run build
```

Assistant integration tests start a disposable PostgreSQL instance on a private
Unix socket, load the metadata-only production quote fixture and additive assistant
migration, and use synthetic tenants plus mocked model/transcription providers.
They never use the application's `DATABASE_URL`, storage or live providers.
