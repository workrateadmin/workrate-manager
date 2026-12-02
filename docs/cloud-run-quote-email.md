# Existing Cloud Run service: quote email configuration

## Required runtime dependencies

Manual and enquiry-generated proposals both call `sendProposalEmail` in
`artifacts/api-server/src/services/customer-comms.ts`. Both use:

- `RESEND_API_KEY`: existing Resend API key with sending permission for `work-rate.uk`.
  This secret exists in the original Replit project. Do not create a replacement account
  or key merely because Cloud Run has not received it.
- `WORKRATE_ENV=production`: existing environment identity, checked independently
  against the existing database and storage markers. Do not change it.
- `WORKRATE_PUBLIC_URL=https://workrate-manager-759419673712.europe-west1.run.app`:
  public proposal URL base, without a trailing path. No production Replit URL fallback.
- Existing authorized PostgreSQL access: reads the quote, optional enquiry and company;
  writes delivery status, recipient, error and sent timestamp. No schema change needed.
- Existing Clerk authentication and tenant ownership checks on send/resend routes.
- Company proposal emails enabled, a valid customer email, and an issued proposal token.
- Installed `resend` SDK and outbound HTTPS to Resend. No SMTP credentials are used.
- PDFKit quote attachment generation. Existing storage read permission is only used for
  an uploaded company logo; missing/invalid logos are optional and do not block PDFs.
  No email attachment bucket, new storage binding or storage write is required.

The fixed From address is `notifications@work-rate.uk`; the business name is the
display name and its contact email is Reply-To. The company
`notificationsFromEmail` setting does not change this verified-domain sender.
DNS/domain verification is managed by Resend, not performed or changed by the app.

## External checks and secure binding (existing service only)

An agent without Google Cloud authorization or access to the Resend account cannot
verify these settings remotely. Replit secret existence is not a Cloud Run binding.

1. In the **existing Resend account**, verify `work-rate.uk` is **Verified** and
   sending is enabled. Confirm the existing key permits sending from this domain
   and the account has available sending quota. Do not rotate keys or add a domain.
2. In Google Cloud Console, select project `project-0f83844f-c2f9-4915-97c`.
   Open Secret Manager. Reuse an existing matching Resend secret if present.
   Otherwise copy the existing **RESEND_API_KEY** from the original Replit project's
   Secrets into a Secret Manager secret using the consoles' secure fields.
   Never paste it into chat, source files, build arguments or command history.
3. On Cloud Run service **workrate-manager**, region **europe-west1**, record the
   currently serving revision and runtime service account. Grant that service account
   **Secret Manager Secret Accessor** on the Resend secret only, if not already granted.
4. Edit the existing service's revision configuration. Add secret reference
   **RESEND_API_KEY** with the existing secret's explicit enabled version. Verify the
   existing **WORKRATE_PUBLIC_URL** has the URL above, correcting only that email URL
   setting if needed. Preserve every other variable, secret/version, image, database,
   service account and storage setting. Do not use a replacement environment-variable
   list or run migrations. A new revision of the same service is required to attach
   a previously missing runtime secret; this is not a new production environment.
5. Before saving, review the change list. Only the email secret reference/public URL
   and narrowly scoped secret-access permission should differ.

## Verification

- Local isolated email tests:
  `node artifacts/api-server/test/build-and-run-proposal-email-tests.mjs`
  (fake Resend, database, PDF and logger; no external delivery).
- Existing manual quote/PDF/runtime tests and WorkRate/API production builds must pass.
- Check GitHub's existing Cloud Build check and the public `/api/runtime-config`
  `buildId` against the pushed source commit. A successful build does not prove email
  configuration, domain verification or delivery.
- Check the Quotes list first to avoid issuing a duplicate of a previously saved quote.
  Use **resend** for an already-issued quote; otherwise issue the intended quote once
  to its real, authorized customer. Confirm `emailDeliveryStatus=sent`, then confirm
  Resend accepted the message and inspect its delivery status. Inspect the received
  proposal link and PDF. The agent must not choose a real customer as a test recipient.
- Repeat with an authorized quote of the other source type when available. Both share
  the tested provider configuration; do not manufacture production records for testing.
- A failed attempt persists a safe `emailError` with a reference. Search Cloud Run
  logs for JSON `event="proposal_email_failed"` and its `reference`. Logs include quote
  ID, stage, reason and an allow-listed provider error code, never raw provider messages,
  customer email addresses, API keys, PDF bytes or proposal tokens.

Do not claim live email delivery works until a real authorized send succeeds.
