# Zoorca V6 server integration

This is a small overlay for the existing server after the Stripe, SSLCOMMERZ/IPN and hosted-demo updates. No new dependency, DB collection, secrets, or live-payment activation.

## Changes
- GET /api/v1/payments/:orderId/status: authenticated buyer/seller-as-buyer, order ownership + payment claim consistency checked, no provider retrieval, no checkout URL or provider payload exposed. Null only when no payment attempt exists.
- GET /api/v1/payments/result and GET/POST /api/v1/payments/sslcommerz/result: browser HTML requests return HTTP 303 to the configured CLIENT_URL /payment/<orderId>/result. Missing/malformed ID returns to /orders. API clients without explicit Accept: text/html still receive JSON. No order mutation, no trust of outcome or POST fields, no arbitrary redirect destination.
- Existing provider verification, webhook/IPN, amount and idempotency safeguards remain intact.

## Environment
Keep existing .env and all secrets. For local testing, server CLIENT_URL=http://localhost:3000, PAYMENT_RESULT_URL=http://localhost:5000/api/v1/payments/result (if set, ensure callback targets the backend). The existing local server guard requires zoorca_dev and test keys. Do not use live details or commercial DB. For hosted demo, CLIENT_URL is the exact deployed frontend HTTPS origin; PAYMENT_RESULT_URL points to the deployed backend callback, and the existing hosted-demo flags, isolated zoorca_demo DB, SSL IPN public base and Stripe webhook settings must be configured. Do not set production client origin to localhost or bypass the sandbox guard. Environment changes require restart/redeploy. Existing attempts have their originally stored return URL; verify from order details if an older attempt has a different callback.

## Test
npm run build
node --test dist/scripts/testPaymentReturn.js
node dist/scripts/testPaymentValidation.js
node dist/scripts/testSslCommerzValidation.js
node dist/scripts/testSslCommerzIpnValidation.js

Full TypeScript build, four new offline return tests and 36 existing offline payment/SSL/IPN checks passed in the reconstructed server environment. No live gateway or actual Atlas transaction was performed by this delivery. Test an isolated demo buyer's order (status null before attempt; status actual after creation); logged-out and other buyer must not receive its payment status. Confirm an HTML callback carrying ?outcome=success without real capture does not mark an order paid. JSON return clients should still receive 200 without mutation.

After testing, commit only these server files:
git add -- src/modules/payments/payment.routes.ts src/modules/payments/payment.service.ts src/modules/payments/payment-return.ts src/scripts/testPaymentReturn.ts docs/PAYMENT-UI-V6-SERVER.md
git commit -m "feat(payments): add owner-scoped status and safe browser return"
git push origin main
