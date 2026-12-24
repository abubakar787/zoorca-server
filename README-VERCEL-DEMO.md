# ZOORCA server: deployment preparation and Stripe sandbox refund

Base: Git commit 035a25d (source review archive). This is an incremental source
update, NOT a complete repository. Copy the ZIP's src/ directory into the existing
zoorca_server directory, merging folders, and replace matching files. Keep .env,
Git history, package.json and package-lock.json. No dependencies changed.
Do not add or share real credentials.

## 1. Local verification first

In PowerShell in C:\zoorca-marketplace\zoorca_server, with the development .env:
    npm run typecheck
    npm run build
    node dist/scripts/testHostedDemoRefund.js
    node dist/scripts/testPaymentValidation.js
    node dist/scripts/testSslCommerzValidation.js
    node dist/scripts/testSslCommerzIpnValidation.js

These compiled JS tests do not call MongoDB or a real payment provider. They test
validation policies. Existing AI, media, password recovery and Google config
offline suites were also run successfully in the review environment.
No actual Vercel deployment, MongoDB integration test or Stripe refund transaction
was executed in that environment. Do not claim a refund live test passed.

## 2. Stripe sandbox refund (local, needs integration test)
Admin, authenticated bearer JWT:
    POST /api/v1/admin/transactions/:orderId/refund
    Content-Type: application/json
    Body: {}
Only full BDT refunds for a confirmed, paid, unshipped Stripe sandbox order.
The DB determines the amount; no client payment ID, amount or status accepted.
The DB transaction claims the refund and blocks shipment BEFORE calling Stripe.
The first successful claim permits one create call with a fixed idempotency key.
Subsequent requests only read the provider to reconcile, never create again.
HTTP 200 indicates a succeeded, matched provider refund. HTTP 202 means processing
or manual review, NOT refunded. A failed/ambiguous request keeps fulfillment
locked; operations must reconcile with Stripe. A refund that is initiated outside
this workflow is not automatically imported. Successful refund changes payment
and order status atomically and records audit history. Listing stays sold pending
manual stock review. Admin transaction list can filter ?refundStatus=succeeded
or requested, processing, review_required. Refunded orders are excluded from the
existing verified-paid analytics and counted in refund-marked order statistics.

Test using an actual Stripe TEST purchase in local zoorca_dev:
- buyer/seller cannot call admin route; invalid bodies fail
- confirmed paid order, never shipped; admin performs full sandbox refund
- provider-confirmed success sets order/payment to refunded; replay cannot refund twice
- try seller shipment after refund; it must fail
- check admin transactions and analytics; check a normal paid order still ships
- use no live keys or real cards.
SSLCOMMERZ refund is NOT implemented; existing sandbox payments remain supported.
We did not fake a refund or mark DB records directly. Async refunds need admin
reconciliation; external refund events, partial refunds, shipped-order refunds
and automatic restock are outside this increment.

## 3. Commit after local checks
Review the changes, then stage only known files:
    git add src README-VERCEL-DEMO.md
    git diff --cached --check
    git status --short
    git commit -m "feat(server): prepare hosted demo and guarded Stripe sandbox refunds"
    git push origin main
Never add .env, API keys or real customer data.

## 4. Vercel initial non-commercial assignment demo
Import GitHub abubakar787/zoorca-server, main branch, repository root, Express framework.
The conventional src/app.ts now default-exports Express; no legacy builds/routes
configuration is necessary. Use supported Node.js 24 runtime if available.
Leave install/build defaults; verify Vercel detects the Express framework.
Local npm run dev/start continue working. Vercel initializes MongoDB and auth
once per warm worker and retries on a failed initialization.

Configure environment variables privately in Vercel for the deployment:
NODE_ENV=production (Vercel generally supplies this)
DB_NAME=zoorca_demo (required separate demo DB; never use zoorca_dev or actual production)
ZOORCA_HOSTED_DEMO=true
ZOORCA_HOSTED_SANDBOX_PAYMENTS=false (initial deployment)
ZOORCA_AI_ENABLED=false (initial deployment, enable after quota protection)
MONGODB_URI=<Atlas connection string for a demo-only database user>
BETTER_AUTH_SECRET=<new strong secret, at least 32 characters>
BETTER_AUTH_URL=<actual HTTPS deployment origin, no trailing path>
CLIENT_URL=<actual allowed HTTPS frontend origin; use API origin for initial API-only test>
No PORT setting needed. Do not copy .env wholesale. Do not share secret values.

Start with an empty separate demo database, not production customer data. Seed
only synthetic demo accounts/catalog through a dedicated follow-up workflow.
Keep optional Google, Resend and R2 credentials absent for the first smoke check.
Vercel functions have a default 4.5 MB request limit; image uploads are capped at
4 MiB on Vercel and 5 MiB locally. Configure dedicated demo R2 buckets later.
Hosted password-reset email is deliberately blocked while the fire-and-forget
delivery workflow lacks serverless background task support; do NOT provide
RESEND_* in Vercel yet. Password login/change remains supported. Local recovery
continues as before. Cross-site Better Auth cookie behavior must be validated
when connecting the frontend; same-site custom subdomains or a same-origin
frontend proxy can be used later, rather than weakening security blindly.

Atlas transactions require a replica set. Use a scoped demo database user.
Configure the Atlas network/firewall for Vercel egress according to the chosen
plan; do not expose unrestricted database credentials or disable DB auth.

## 5. Smoke check after deployment (replace actual origin)
GET /api/health -> 200
GET /api/ready -> database connected
GET /api/v1/listings -> success (may be empty until seeded)
GET /api/v1/ai/status -> disabled
Check Vercel runtime logs for sanitized errors. Verify unauthenticated protected
routes return 401. Test auth with dedicated demo accounts only.

## 6. Enable integrations one at a time AFTER smoke check
- Stripe test-only credentials and webhook secret; PAYMENT_RESULT_URL must use
  the API origin. Stripe endpoint /api/v1/payments/webhooks/stripe.
- SSLCOMMERZ sandbox credentials only. Return URL uses configured HTTPS API
  origin. If using IPN, set the secret and public callback base
  /api/v1/payments/webhooks/sslcommerz on the same API origin.
- Enable ZOORCA_HOSTED_SANDBOX_PAYMENTS=true only after local sandbox tests,
  hosted callback tests and Vercel protection/webhook reachability checks.
- AI_PROVIDER=groq, GROQ_MODEL=openai/gpt-oss-20b, GROQ_API_KEY (private).
  Enable ZOORCA_AI_ENABLED=true only after distributed quota/rate-limit review.
- Google OAuth requires the actual deployed callback URI. Do not weaken CORS.
  Use same-site auth integration and test sessions when the client is ready.

Public deployment is limited to assignment/demo use; payment gateways are
sandbox only. Per-process AI/media limits, real payment processing, verified
SSLCommerz refunds, hosted reset email, distributed abuse protection, automated
expiry maintenance, final frontend/auth integration and live deployment tests
remain pending. No production-readiness claim.
