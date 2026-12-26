# ZOORCA Fashion & Footwear | Marketplace API

**A modular TypeScript / Express backend for a verified, role-based multi-vendor marketplace.**

ZOORCA provides structured buying and selling of new and pre-owned fashion, seller verification, moderated listings, secure sandbox transactions, reviews, analytics and AI-assisted discovery. The API is the source of truth for permissions, available inventory, exact prices, verified payment states and order history.

Built for **Assignment 10 — CAT_0004 (Community Buy & Sell Marketplace)** and adapted to the original ZOORCA brand. This release supports an academic demo and intentionally does not process live commercial payments.

## Project links

| Resource | Link / status |
| --- | --- |
| Server repository | [zoorca-server](https://github.com/abubakar787/zoorca-server) |
| Client repository | [zoorca-client](https://github.com/abubakar787/zoorca-client) |
| Live API | Pending verification — replace with the deployed backend HTTPS URL before submission. |
| Live website | Pending deployment — replace with the verified frontend HTTPS URL. |
| Local API | http://localhost:5000/api/v1 |
| Health / readiness | http://localhost:5000/api/health · http://localhost:5000/api/ready |
| Developer | [Anas Tech Solutions](https://www.anastechsolutions.com) |

Confirm actual remotes and live URLs before publication. Do not submit placeholder or unverified deployment links.

## Major modules

### Authentication, accounts and access control
- Better Auth with MongoDB adapter; email/password registration and login, optional Google OAuth, session-based logout and password management.
- Buy intent creates a buyer; Sell intent creates a seller with pending approval. Public requests cannot set admin role, approval, ban or suspension flags.
- Strong password validation on email signup (minimum eight characters, upper/lowercase). Email uniqueness and credential hashing are handled by Better Auth.
- Short-lived signed JWTs verified via JOSE and Better Auth public keys, checking issuer, audience, expiry and session identity. Current database role, ban and seller approval status are checked on protected requests.
- Buyer profile management, approved-seller business settings and admin user lookup.
- Private seller verification applications, transactional approval/rejection, notification and audit trail. Admin pending promotion cannot bypass document verification.
- Admin ban/unban and seller suspend/restore. Role transitions revoke existing sessions where appropriate.

| Actor | Permitted operations |
| --- | --- |
| Guest | Public eligible categories/listings, public seller stores/reviews, AI shopping search |
| Buyer (`buyer`, equivalent to assignment's `user`) | Own profile, wishlist, purchase orders, payments, delivered-order reviews, seller application |
| Pending/rejected/suspended seller | Buyer functions as allowed, restricted seller status; no approved-seller listing/fulfilment privilege |
| Approved active seller | Own listings, purchases, sales fulfilment, business profile and scoped analytics |
| Administrator | User/seller/application/catalog moderation, orders, transactions, review moderation, announcements, platform analytics and recovery management |

### Catalog, inventory and storage
- Dynamic category management with linked-listing deletion protection.
- Seller listing creation, edit and safe archival; listings are pending until administrator approval.
- New, like-new, used and refurbished condition enum; price, location, description, image gallery, size and colour attributes.
- Approved eligible active products exposed through backend search, filtering, sorting and pagination. Feature/unfeature, seller store and public view-count tracking.
- Single-unit listing reservation prevents multiple buyers reserving/selling the same item; historical order snapshots survive archival.
- Cloudflare R2 for product/profile media and a separate private verification bucket. Uploaded images are validated and processed using Sharp; authorized verification access uses time-limited signed URLs.

### Orders and verified payments
- Authenticated checkout, address validation and database-authoritative listing/amount checks.
- Integer minor-unit money storage in BDT, atomic reservation and consistent order snapshot.
- Stripe sandbox hosted checkout and signature-verified raw-body webhook handling.
- SSLCOMMERZ sandbox hosted payment and validated transaction/IPN flow; available sandbox methods depend on gateway configuration.
- Payment state separate from order state. Prevent duplicate processing, invalid/cancelled checkout, cross-owner access and unverified paid transitions.
- Payment history, reconciliation, eligible cancellation, seller shipment, buyer delivery confirmation and verified paid-order text receipt.
- Supported refund workflow: full Stripe sandbox refund of an eligible confirmed, paid, unshipped order, with provider verification and manual review when ambiguous. SSLCOMMERZ refund is not implemented; no invented refund success.

```mermaid
flowchart LR
  A[Approved available listing] --> B[Reserve and create pending order]
  B --> C[Hosted sandbox payment]
  C --> D{Server provider verification}
  D -->|Verified| E[Paid / confirmed]
  E --> F[Seller ships]
  F --> G[Buyer confirms delivery]
  G --> H[Unique eligible review]
  D -->|Unresolved| I[Pending / failed / manual review]
```

### Community and marketplace operations
- Private per-account wishlist with idempotent save/remove.
- Verified delivered-order review with unique order reference and admin moderation; public seller/listing/community review projections expose only safe public data.
- Persistent notification events and scoped read status; listing approval/rejection, application decisions, payment success, new paid orders and fulfilment updates.
- Admin announcements with schedule, priority, activation and revision controls for the continuous marquee.
- Consent-based sales recovery for cart/order interest and incomplete checkout, with verified conversion and protected follow-up state. Contact is scoped, time-limited and withdrawable; demo hides real contact and does not send unsolicited communications.
- Aggregation analytics for buyer, seller and administrator dashboards. Verified financial basis, monthly order/revenue trends, listing status distributions, category popularity and seller application counts/trends.

### AI-powered shopping assistant (mandatory)
Groq is the configured project provider, with provider abstraction for supported alternatives. Requests pass through bounded validation, public catalog retrieval and FAQ/tool selection. Search returns actual eligible products and current public prices; unavailable or invalid results are handled without inventing data. All model API keys stay server-side. Origin checks, rate limits and public-data-only projections limit exposure. English and Bangla client interaction is supported.

## Assignment challenge traceability

| Required challenge | Server evidence |
| --- | --- |
| 1 — AI Shopping Assistant | `modules/ai`: chat/status, provider, tool schema, public catalog retrieval, FAQ and rate-limit. Groq is permitted by the assignment's alternative-provider rule. |
| 2 — Advanced search | `modules/listings`: server-side Mongo query filters, sorting, paging and counts; title/description, category, min/max price, condition and location. |
| 3 — JWT and RBAC | `lib/auth.ts`, `middlewares/authenticate.ts`, `middlewares/authorize.ts`: Better Auth JWT, verified session, current role, approved seller guard and scoped ownership. |
| 4 — Aggregation analytics | `modules/analytics`: Mongo aggregation using `$match`, `$group`, `$project`, `$lookup`, `$sort` and additional operators; three scoped dashboards. |

## Technology and npm packages

| Layer | Packages |
| --- | --- |
| Runtime and language | Node.js, `typescript`, `tsx` |
| HTTP and environment | `express`, `cors`, `helmet`, `dotenv` |
| Database | `mongodb`, `mongoose` |
| Authentication / authorization | `better-auth`, `@better-auth/mongo-adapter`, `jose` |
| Validation | `zod` |
| Media and storage | `multer`, `sharp`, `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` |
| Payment | `stripe`; SSLCOMMERZ via server-side HTTP integration |
| AI and email | Groq via HTTP provider integration; optional Resend password-recovery integration |
| Types and development | `@types/node`, `@types/express`, `@types/cors`, `@types/multer`, `tsx` |

Exact dependency versions are in the repository's `package.json` and lockfile. The V13 source snapshot has Express, Better Auth, TypeScript, MongoDB, Stripe, Zod and all packages named above; do not substitute an old manifest.

## Architecture and logical data model

```mermaid
flowchart TD
  C[Next.js client] -->|HTTPS + auth| E[Express router / middleware]
  E --> S[Validated modular services]
  E --> BA[Better Auth]
  BA --> DB[(MongoDB)]
  S --> DB
  S --> R2[Public and private R2]
  S --> PG[Payment providers sandbox]
  S --> AI[AI provider]
```

| Business entities | Relationship / purpose |
| --- | --- |
| `user` | Better Auth account, buyer/seller/admin role, seller status and profile |
| `categories` | Named collection used by product listings |
| `listings` | Seller-owned catalog records with category, images, condition, price, moderation and availability |
| `orders` | Buyer/seller/listing relationship and immutable historical listing snapshot |
| `payments` | Order/provider attempt, unique transaction identity, verified amount, status and reconciliation |
| `reviews` | One eligible order review, references reviewer, seller and listing |
| `sellerApplications` | Private verification workflow and auditable administrator decisions |
| `notifications` | Owner-scoped business-event inbox and read status |

Better Auth's `account`, `session`, key/verification stores and auxiliary collections for media, audit, AI rate limits, announcements and sales recovery are deliberate technical extensions. Password hashes reside in Better Auth credential records rather than plain-text user fields, prices use integer minor units, and the internal `buyer` role serves the assignment's `user` role. The assignment says eight collections but enumerates seven; these logical entities preserve the intended relationships.

## API overview

Base: `/api/v1`; Better Auth routes use `/api/auth`.

| Method / route | Purpose | Access |
| --- | --- | --- |
| GET `/api/health`, `/api/ready` | Service health and database readiness | Public |
| POST `/api/auth/sign-up/email`, `/api/auth/sign-in/email` | Signup/login; registration intent buy/sell | Public/auth |
| GET `/api/auth/token` | JWT from authenticated session | Session |
| GET/PATCH `/users/me` | Own profile | Authenticated |
| GET/PATCH `/users/me/business` | Own business settings | Approved seller |
| GET `/categories`, `/categories/:slug` | Active categories | Public |
| GET `/listings`, `/listings/featured`, `/listings/:id` | Public catalog | Public |
| GET `/sellers/:id/store` | Public approved seller store | Public |
| GET `/reviews/listings/:listingId`, `/reviews/community` | Public verified review information | Public |
| GET `/sellers/:sellerId/reviews` | Public seller feedback | Public |
| POST `/uploads/profile`, `/uploads/product`, `/uploads/verification` | Validated, role-scoped uploads | Auth + permission |
| POST `/seller-applications`, GET `/seller-applications/me` | Apply and view own status | Eligible applicant |
| GET/POST `/seller/listings`, PATCH/DELETE `/seller/listings/:id` | Own listing management and archive | Approved seller |
| GET `/seller/sales`, PATCH `/seller/sales/:id/ship` | Own fulfilment | Approved seller |
| POST `/orders`, GET `/orders/me`, GET `/orders/:id` | Create and inspect owned purchases | Purchaser / authorized |
| PATCH `/orders/:id/cancel`, `/orders/:id/deliver` | Eligible cancellation/delivery | Owner |
| GET `/orders/:id/receipt` | Verified receipt data | Authorized |
| POST `/payments/:orderId/initiate`, GET `/payments/:orderId/status` | Hosted sandbox payment | Purchaser |
| GET `/payments/me`, `/payments/sales` | Scoped payment history | Purchaser / seller |
| POST `/payments/webhooks/stripe` | Verified raw-body Stripe webhook | Provider signature |
| POST `/payments/webhooks/sslcommerz/:attemptId/:token` | Validated SSLCOMMERZ IPN | Verified provider |
| GET `/ai/status`, POST `/ai/chat` | Config status and chat (GET status / POST chat) | Public, bounded |
| GET `/analytics/user`, `/analytics/seller`, `/analytics/admin` | Role-scoped statistics | Role |
| GET/PUT/DELETE `/wishlist/:listingId`, GET `/wishlist` | Own favourites | Purchaser |
| POST `/reviews`, GET `/reviews/me` | Eligible unique review and own history | Purchaser |
| GET `/notifications`, `/notifications/count`, PATCH `/notifications/:id/read` | Own notification inbox | Authenticated |
| GET `/product-updates` | Active scheduled public announcements | Public |
| GET `/admin/users`, PATCH `/admin/users/:id/ban`, `/admin/users/:id/promote-seller` | Admin account tools and pending promotion | Admin |
| GET `/admin/sellers`, PATCH `/admin/sellers/:id/suspension` | Seller management | Admin |
| GET `/admin/seller-applications`, PATCH `/admin/seller-applications/:id/review` | Verification decisions | Admin |
| GET/POST `/admin/categories`, PATCH/DELETE `/admin/categories/:id` | Category CRUD | Admin |
| GET `/admin/listings`, PATCH `/admin/listings/:id/moderation`, `/admin/listings/:id/featured` | Moderation/feature management | Admin |
| GET `/admin/orders`, `/admin/transactions`, POST `/admin/transactions/:orderId/refund` | Orders, transactions, eligible Stripe refund | Admin |
| GET `/admin/reviews`, DELETE `/admin/reviews/:id` | Review moderation | Admin |
| GET/POST `/admin/product-updates`, PATCH `/admin/product-updates/:id` | Scheduled announcements | Admin |
| POST `/sales-recovery/events`, PUT `/sales-recovery/consent/:id` | Scoped purchase intent and consent | Purchaser |
| GET `/admin/sales-recovery`, `/admin/sales-recovery/summary` | Protected recovery dashboard | Admin |

Representative endpoint list; route modules and Zod schemas define the complete request contracts. The public search supports e.g. `GET /api/v1/listings?category=footwear&condition=new&maxPrice=2500&sort=price_asc&page=1&limit=12`.

## Project structure

```text
src/
  app.ts                  Express application and hosted entrypoint
  server.ts               Local server bootstrap
  config/                 Environment validation, Mongo, hosted-demo and gateway guards
  lib/                    Better Auth and registration policy
  middlewares/            Authentication, authorization, error handling
  modules/
    users/                Account and admin controls
    seller-applications/  Private verification and review
    categories/           Catalog categories
    listings/             Moderated product records and search
    media/                Uploads
    orders/               Reservations and fulfilment
    payments/             Verified payment lifecycle
    reviews/              Verified buyer reviews
    wishlist/            Scoped favourites
    notifications/       Business-event inbox
    analytics/           MongoDB aggregations
    ai/                  Public-data-grounded assistant
    product-updates/     Announcement management
    recovery/            Consent-based sales recovery
  integrations/           Storage, payment and email adapters
  scripts/                Explicitly guarded development/demo setup and tests
  types/                  Auth and domain types
tests/                    Isolated policy, adapter and regression tests
```

## Local setup

Prerequisites: supported Node.js LTS, npm, Git, MongoDB Atlas (transaction-capable cluster) and dedicated development credentials for optional external services.

```bash
git clone https://github.com/abubakar787/zoorca-server.git
cd zoorca-server
npm install
```

Create/maintain a private `.env` using the repository's existing example. An illustrative base configuration is below; replace placeholder values locally, never commit them.

```dotenv
PORT=5000
NODE_ENV=development
CLIENT_URL=http://localhost:3000
BETTER_AUTH_URL=http://localhost:5000
DB_NAME=zoorca_dev
MONGODB_URI=<development MongoDB connection string>
BETTER_AUTH_SECRET=<random private secret of at least 32 characters>
ZOORCA_AI_ENABLED=false
ZOORCA_HOSTED_DEMO=false
ZOORCA_HOSTED_SANDBOX_PAYMENTS=false
```

### Optional integration environment keys

Configure only the service you are testing. Do not assign a partial configuration or use production payment credentials.

| Integration | Variables |
| --- | --- |
| Groq AI | `ZOORCA_AI_ENABLED=true`, `AI_PROVIDER=groq`, `GROQ_API_KEY`, optional `GROQ_MODEL` |
| R2 object storage | `STORAGE_PROVIDER=r2`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PRIVATE_BUCKET_NAME`, `R2_PUBLIC_URL` |
| Stripe sandbox | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PAYMENT_RESULT_URL` |
| SSLCOMMERZ sandbox | `SSLCOMMERZ_STORE_ID`, `SSLCOMMERZ_STORE_PASSWORD`, configured callback/IPN origin via `SSLCOMMERZ_IPN_PUBLIC_URL`, `SSLCOMMERZ_IPN_SECRET` where supported |
| Google OAuth | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and matching callback |
| Local email recovery | `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `RESEND_TEST_RECIPIENT` (owned test mailbox only) |
| Hosted academic demo | `NODE_ENV=production`, `DB_NAME=zoorca_demo`, `ZOORCA_HOSTED_DEMO=true`, exact HTTPS frontend/backend origins, optional `ZOORCA_HOSTED_SANDBOX_PAYMENTS=true` only after verification |

Use distinct public/private R2 buckets. Vercel password recovery is intentionally blocked until reliable background email delivery is integrated; omit Resend variables in the hosted demo. Do not enable real contact processing or live payments.

```bash
npm run dev        # tsx watch; localhost:5000
npm run typecheck  # tsc --noEmit
npm run build      # compile TypeScript
npm run start      # run compiled server
node --import tsx --test tests/*.test.ts
```

`npm test` is not the configured regression runner in the supplied manifest. Use the explicit Node/tsx test command; live provider scripts are separate and must use isolated sandbox fixtures.

## Demo accounts and seed safety

The following are **synthetic demo accounts**, provisioned only by the explicit seed against the selected development/demo database. Passwords are set privately by the project owner; confirm actual accounts before submission.

| Role | Email | Password |
| --- | --- | --- |
| Admin | `admin@example.com` | Dedicated demo admin password, provided privately to assessor |
| Buyer | `buyer1@example.com` | Dedicated demo user password, provided privately |
| Approved Seller | `seller1@example.com` | Dedicated demo user password, provided privately |
| Secondary buyer/seller | `buyer2@example.com`, `seller2@example.com` | Dedicated demo user password |

Run `npm run seed:accounts` only in local `zoorca_dev` with the required separately configured `ZOORCA_MAIN_ADMIN_PASSWORD`, `ZOORCA_DEMO_ADMIN_PASSWORD` and `ZOORCA_DEMO_USER_PASSWORD`. In hosted-demo mode only the two demo password variables are required. V13 supports **local CLI-only** hosted-demo seeding via `npm run seed:accounts -- --seed-hosted-demo` when the process uses a verified isolated `zoorca_demo` environment with the explicit hosted-demo flag and actual HTTPS origins. It refuses real production DBs and Vercel runtime seeding, does not reset existing accounts, and excludes the permanent business administrator from hosted seeding. Use a separately scoped DB user and distinct strong demo credentials. Never disclose the real administrator account, provider keys, or private verification files. Complete the instructor's credential requirement through the course-approved submission process.

A hosted demo database starts empty. Populate synthetic **approved** products through authorized seller and moderator workflows, enough for at least two catalog pages. The original development photo import guard must not be bypassed; do not clone the full local database with customer/test histories.

## Security and integrity

- Secrets are server-side environment variables; strict CORS and exact trusted origins, input validation, helmet, bounded bodies and uploads, and sanitized errors.
- JWT signature and claims verified by JOSE/Better Auth, current session and account status verified before scoped actions.
- No client-controlled role, seller approval, amount, payment state or arbitrary seller ownership assignment.
- Database transactions for sensitive role decisions, reservations, order transitions and provider reconciliation; unique indexes for critical duplicate prevention.
- Server-verified provider callbacks, no unverified paid status or double successful payment for one order.
- Verified delivery and single-review checks, category deletion protection, listing archival with retained historical data.
- Private verification storage; public AI/review projections and no private credentials, profile documents or payments in AI.
- Consent-gated recovery, no real demonstration contact data, audited follow-up state, separation of incomplete checkout and verified conversion.
- No destructive migration for assignment naming differences.

## Deployment

Target: Vercel for the academic demo. Existing hosted Express app exports from `src/app.ts`. Connect the verified server repository and configure the actual HTTPS origins privately. Use a separate `zoorca_demo` database, scoped Atlas user, dedicated demo storage and new auth secret. Begin with hosted sandbox payments and AI disabled; check health/readiness before enabling matching sandbox settings. Enable only sandbox keys and verified callback URLs. Never deploy the development DB or real users to the academic demo.

Deploy the Next.js client second, using the actual API origin for `NEXT_PUBLIC_API_URL`. Different-site auth cookies may have browser restrictions; verify the real frontend/backend session setup and stable HTTPS origin strategy. Avoid permissive CORS or weakening auth. Password recovery is locally configurable but requires further serverless email delivery work for Vercel.

Release checks:
- Health/readiness, API routing/CORS, all three roles and private frontend route refresh.
- Buy/Sell signup, pending seller guard, private verification, approval/rejection, owner isolation, moderation and two-page catalog search.
- Sandbox Stripe and SSLCOMMERZ callbacks, duplicate events, authoritative amounts, cancellation/reconciliation, eligible Stripe refund and seller/buyer delivery lifecycle.
- Notifications and single delivered-order review; real scoped analytics reconciled with verified fixture payments.
- Groq public-data assistant, bilingual request/filter/FAQ tests, no-result and error behaviour.
- Confirm actual live links, synthetic test accounts and at least **12 meaningful server commits**.

### Verification and limitations

V13 offline audit recorded **23 passing backend regression tests** and a successful TypeScript build. Tests include actual Better Auth signup handlers using an in-memory adapter, mocked Mongo operations, validation, authorization, recovery and AI contracts. These results are not proof of a live database transaction, hosted gateway callback or successful Vercel deployment. Re-run the suite in the final repository and complete live sandbox smoke tests.

This implementation represents single-item listings and a hosted academic sandbox, not real multi-quantity inventory or unrestricted live commerce. Stripe sandbox refund is limited to supported eligible orders. SSLCOMMERZ refund, PDF invoice, seller-sponsored promotion, messaging, push notifications, price-drop notifications and automated transactional event email are not claimed complete. Seller ships; buyer confirms receipt to preserve review eligibility. Admin promotion sets seller/pending and requires verification approval; optional Google signup starts as buyer. Public policy text must be reviewed before real business use.

## Developer

Designed and developed by **Mohammad Abubakar / [Anas Tech Solutions](https://www.anastechsolutions.com)** for ZOORCA Fashion & Footwear.

Original ZOORCA project implementation; adapted from the Assignment 10 marketplace specification. Third-party services and libraries retain their own licensing and terms.
