# WorkRate logo ownership and saved-document restoration release

## Scope and release gates

This candidate adds tenant-bound logo ownership and an audited restoration path for saved quotations and invoices. The only deployment route authorized for WorkRate is GitHub `main` → Cloud Build → Cloud Run. This document records the approved migration and remaining deployment gate; it does not authorize a production configuration change.

The clean candidate is based directly on verified production parent commit `cf53bc51a37c29518967e12be3a934cdab2dfe84`, which is the deployed Task #125 storage-authorization release. GitHub `main` and the Cloud Run runtime both reported this build ID before Task #123 preparation.

The candidate includes migrations `0028_company_logo_ownership_and_restoration.sql` and `0029_document_logo_restoration_previews.sql`. The production database must have both migrations before the candidate serves requests. Application startup must not apply either migration.

The migrations were applied to Neon project `dark-dream-32074019`, database `neondb`, branch `production`, after temporary-branch verification. The code candidate has not yet been pushed or deployed.

## User restoration flow

1. A business owner uploads a logo in Business settings. The API stores the object under a server-derived tenant namespace, records its authenticated owner and company, verifies the stored object, and only then accepts the logo reference as branding.
2. The owner opens **Restore on saved documents** from Business settings. The page lists that tenant's saved quotations and invoices and supports searching and selecting up to 500 records per operation.
3. **Review selected** asks the server to re-authorize every record and verify the current saved logo. The preview names the company, logo, record reference, customer, status, and whether that logo is already current.
4. The owner explicitly confirms the exact preview. The server locks the one-use, ten-minute preview, the company and logo record, and selected documents; it rechecks tenant ownership and a SHA-256 fingerprint of every selected saved record; then it appends restoration audit rows atomically. Stale, expired, reused, or cross-tenant selections fail without a partial restoration.
5. The PDF renderer and active customer proposal view resolve the latest authorized restoration for each document. The application does not rewrite the quotation or invoice row. Existing sent/downloaded PDF copies remain unchanged; future PDFs and any active proposal page show the restored logo. The owner does not recreate or edit each quotation.

Legacy logo URLs and branding snapshots are not accepted as proof of object ownership. If an existing upload has no trustworthy owner record, the business owner must upload it again before restoration.

## Migration details

- `0028` adds authenticated owner/company metadata for company logo objects and append-only document-logo restoration records.
- `0029` adds `document_logo_restoration_previews`, which stores the authenticated owner, company, verified logo asset, selected document IDs, document fingerprint, expiry and one-use timestamp. It contains no copied financial data.
- Both migrations are additive. They do not update quote or invoice rows, financial values, acceptance fields, saved branding snapshots, or existing PDF files.
- Applied `0028` before `0029` through Neon's temporary-branch migration flow, then verified the expected columns, foreign keys and indexes and confirmed the immutable database environment marker remains `production`.
- The migrations add tables and indexes only; they do not update existing quote, invoice, financial, acceptance, branding-snapshot or PDF rows.

## Production PITR and migration verification

- Neon reports the `production` branch as the default, ready branch in `aws-eu-west-2`, and the database marker is `production`.
- Neon's configured PITR history window is 21,600 seconds (six hours). A read-only historical schema comparison immediately before migration succeeded for `2027-01-02T14:46:24Z` through `2027-01-02T14:47:20Z`. That point remains within the window until about `20:47:20Z`; complete the rollout before then or verify a fresh point again. No restore or customer-row query was run.
- Both SQL files were prepared on temporary branch `br-frosty-meadow-bj1y0jic`, derived from production. The expected three tables, 30 columns, seven indexes and six foreign keys were verified there. The migration completion removed the temporary branch.
- The migrations then applied to the exact production target as 11 statements. Read-only verification confirmed the three tables, all 30 expected columns, seven indexes, six foreign keys and the unchanged `production` marker. No quote, invoice, customer or financial rows were read or updated.
- No manual restore, Neon setting change, Cloud Run configuration change or secret change was required. Neon Instant Restore was not used because it overwrites its target branch.

## Deployment order

1. Immediately before deployment, confirm GitHub `main` and the Cloud Run runtime still report parent `cf53bc51a37c29518967e12be3a934cdab2dfe84`.
2. Review the exact candidate SHA and file diff; the approved regression tests, API typecheck, and API/WorkRate production builds have passed.
3. The PITR and migration gates are complete as recorded above.
4. Push the reviewed candidate to GitHub `main`; the existing Cloud Build pipeline builds and deploys it through Cloud Run. Do not use Replit Publish.
5. Verify the Cloud Run runtime build ID, revision health, startup schema checks, and restoration page/API. Then run a controlled tenant-owned synthetic document check without changing customer financial records.

The production migration has been applied. No candidate push, Cloud Build trigger, Cloud Run deployment, production configuration change, or secret change has been performed yet.

## Rollback

- If the application build or runtime fails, route Cloud Run back to the previously healthy revision whose runtime build ID matches the verified production parent.
- Keep the two additive tables and metadata in place during application rollback. The previous application does not use the preview table, and dropping restoration history or owner metadata is not a safe rollback.
- If a migration fails before commit, confirm the database transaction rolled back, inspect the schema against the expected pre-migration state, and do not deploy the candidate.
- If the schema is committed but the application deployment is stopped, leave the additive schema in place and investigate before retrying. Do not run a destructive reverse migration.
- A database restore is a last resort only under the database operator's approved recovery plan; restoring a full production backup can discard later customer changes and requires explicit incident approval.

## Security and data-preservation checks

- All selected document IDs are resolved server-side; the backend rejects missing, foreign-tenant, wrong-type and stale records without returning customer details for unauthorized records.
- The current logo must have a trusted owner/company record, and its object is re-verified from configured storage before preview and confirmation.
- Confirmation uses a one-use preview with expiry, transactional row locks, an owner/company recheck, and a fingerprint check. A repeated confirmation cannot add a second restoration from the same preview.
- Restoration is append-only and records the prior branding snapshot hash and issued status. The application does not modify numbers, dates, line items, totals, VAT, terms, payment status, acceptance data, document references, or historical issued copies.
- Production storage and customer documents were not accessed; production database checks read only branch, history, environment-marker and schema metadata.
