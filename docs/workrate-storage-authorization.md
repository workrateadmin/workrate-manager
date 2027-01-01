# WorkRate private storage authorization

## Finding and evidence boundary

The shared `GET /api/storage/objects/*` handler previously resolved and streamed private bucket objects without a tenant/resource ownership check. Finance namespace paths were separately excluded. The application also exposed the local `/uploads` directory through an unauthenticated static-file mount.

The code-level authorization weakness is confirmed. This does not establish that any customer object was read. No customer path was queried, no object body was accessed, and no production storage or access logs were reviewed as part of this remediation.

This application change requires no database migration and does not modify production objects or storage configuration. It authorizes reads through existing tenant-owned document references.

## Access rules

- Explicitly configured public assets remain available through `/api/storage/public-objects/*`.
- Private GCS objects require a Clerk user whose tenant-owned database records reference the exact object, or a short-lived signed media grant bound to one enquiry and one exact object.
- Customer chat upload and concept-image responses issue 24-hour media grants only after validating the chat token/enquiry relationship. The URL does not contain the underlying chat token.
- Local `/uploads/:filename` files are no longer served by an unrestricted static mount. They use the same tenant-record or enquiry-bound media authorization.
- Matching uses the resolved bucket/object identity, not substring matches. Missing, malformed, cross-environment, stale, or unauthorized references fail closed and do not disclose whether a private object exists.
- Finance paths remain unavailable from the shared object route and continue through the existing receipt endpoint, which authorizes the owning tenant before downloading.
- Private responses use `no-store`, `Vary: Cookie`, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`.

## Callers covered

- Enquiry attachment images and PDFs, including WhatsApp media, resolve through the owning enquiry.
- Customer chat uploads and generated concept visuals use enquiry-bound signed media grants.
- Job completion photos and production documents resolve through the owning job.
- Company quote/invoice template references resolve only through the owner’s company record.
- Finance receipt files continue through the tenant-authorized finance route, not the shared storage endpoint.

The job’s client-supplied `attachmentUrls` field is not treated as proof of ownership. Enquiry attachment records or server-written job file records must independently authorize any private object read.

## Deployment and rollback

Deploy this authorization change separately from the logo-restoration candidate and only after separate release authorization.

Before rollout, configure `WORKRATE_CHAT_MEDIA_SIGNING_SECRET` from a dedicated Secret Manager secret containing at least 32 random bytes. Grant the Cloud Run service identity `roles/secretmanager.secretAccessor` on that secret and map it as an environment variable; do not reuse `SESSION_SECRET`. Then run the storage authorization tests, API typecheck, and production build, and smoke-test public assets, signed-in tenant-owned job/enquiry media, customer chat upload/concept media, and finance receipt downloads with synthetic records.

Customer-media grants expire after 24 hours. A fresh grant is issued again when the customer-authorized chat upload or concept-status response is requested. Keep the signing secret stable; rotating it invalidates previously issued grants, which must be renewed through the chat flow.

If a supported private asset fails authorization, preserve the deny-by-default behavior. Identify the missing tenant-owned database association or caller URL path; do not make the object public or allow a bucket-wide fallback.

If the application needs rollback, restore the previous application revision only with explicit authorization and incident review. The earlier revision lacks these read checks, so rolling back reintroduces the exposure. Do not change storage ACLs, migrate files, or alter production configuration as part of application rollback.

## Read-only exposure review

An authorized operator may review Cloud Run request logs and provider storage audit metadata for requests to the shared object route during the relevant retention window. Review only timestamps, route/status, principal or service identity, object name where policy permits, and request outcome. Do not retrieve object bodies or enumerate customer files. Preserve the evidence and distinguish:

- **Confirmed:** the deployed code path lacked tenant authorization.
- **Not established:** whether a particular customer object was successfully read or disclosed.

If logs establish a successful unauthorized read, stop normal rollout and use the organization’s incident process. No production log review or containment change has been performed by this task.
