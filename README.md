# PizzaHub — Server (Express API)

Express backend for PizzaHub: menu CRUD and admin approval, customer/vendor
orders, vendor Premium subscriptions via Stripe, profile management, and
admin statistics/user/transaction APIs. Authentication is **not** implemented
here — Better Auth lives entirely in the Next.js client and only *issues*
JWTs; this server verifies them.

- **Server repository:** https://github.com/jobayerh99/pizza-hub-server
- **Client repository:** https://github.com/jobayerh99/pizza-hub-client
- **Live URL:** not deployed yet (see Deployment below).

## Run locally

```bash
npm install
cp .env.example .env   # fill in real values (never commit .env)
node index.js          # or: npm start  (default http://localhost:5000)
```

The server connects to MongoDB and creates indexes **before** listening, and
shuts down gracefully on SIGINT/SIGTERM. Architecture: one `MongoClient`
singleton (`db.js`, use `getDb()`), routers per domain (`routes/menu.js`,
`routes/orders.js`, `routes/subscriptions.js`, `routes/admin.js`,
`routes/profile.js`), JWT/role middleware (`middleware/auth.js`),
Stripe helpers (`lib/stripe.js`).

## Environment variables (names only — see `.env.example`)

`PORT`, `NODE_ENV`, `MONGODB_URI`, `MONGODB_DATABASE`, `CLIENT_URL` /
`FRONTEND_URL` (CORS allowlist, comma-separated), `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_PREMIUM_PRICE_ID`, `IMGBB_API_KEY`,
`AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_JWKS_URL`, `AUTH_JWT_ALGORITHM`
(default `EdDSA`), `AUTH_USER_COLLECTION` (default `user`).

## How authentication & authorization work

1. The Next.js app's Better Auth JWT plugin issues short-lived tokens
   (`GET /api/auth/token` on the client, session cookie required).
2. `middleware/auth.js` verifies tokens with `jose` against the client's
   public JWKS endpoint (`AUTH_JWKS_URL`, e.g. `…/api/auth/jwks`), checking
   issuer, audience, and algorithm. No signing secret exists server-side.
3. Identity and role are always re-read from the MongoDB `user` document
   (JWT subject → user). Blocked users (`isBlocked`) are rejected on every
   protected route; an expired Premium entitlement is written back to
   `free` exactly once.
4. `requireRole('customer' | 'vendor' | 'admin')` guards each route group.
   The frontend never supplies authoritative role/plan/identity values.

## API summary

All responses: `{ success: true, data }` or `{ success: false, error }`.

**Menu** — `GET /menu/featured?limit=6`, `GET /menu` (public; only
`approved` + available; query: `search` (escaped, case-insensitive item-name
regex), `category`, `location` (exact, case-insensitive), `minPrice`,
`maxPrice`, `sort=newest|price_asc|price_desc`, `page`, `limit` with
`{ items, pagination }`), `GET /menu/:id` (auth).
Vendor: `POST/GET /vendor/menu-items`, `GET/PUT/DELETE /vendor/menu-items/:id`,
`PATCH /vendor/menu-items/:id/availability`.
Admin: `GET /admin/menu-items` (+ `status`, `category`, `location`, `search`,
`vendorId`, pagination), `GET /admin/menu-items/:id`,
`POST …/approve`, `POST …/reject` (reason), `PATCH …/status`, `DELETE …/:id`.
Free vendors are capped at 3 active items (checked atomically in a Mongo
transaction); Premium vendors are unlimited and prioritized in
`/menu/featured`. Images are validated (JPEG/PNG/WebP, ≤5 MB, type sniffed)
and uploaded to ImgBB with the server-side key.

**Orders** — Customer: `POST /orders` (duplicate active order for same
item+date rejected via unique `activeDuplicateKey`), `GET /orders`,
`GET /orders/:id`, `PATCH /orders/:id/cancel`, `GET /customer/dashboard/stats`.
Vendor: `GET /vendor/orders`, `GET /vendor/orders/:id`,
`PATCH /vendor/orders/:id/accept|reject` (conditional `status: 'pending'`
update, so concurrent decisions cannot both succeed),
`GET /vendor/dashboard/stats`. Statuses are only
`pending | accepted | rejected | cancelled`. Every transition appends a
server-created `statusHistory` event (`status`, `changedAt`, `changedBy`,
`actorRole`); legacy orders without stored history are serialized with a
timeline derived only from existing timestamps and flagged `derived`.

**Profile** — `GET/PATCH /profile` (aliases `/users/me/profile`),
`POST /profile/image` (aliases too). Allowlisted fields only (`name`,
`businessName` for vendors, `image`); protected fields (email, role,
subscription, blocked, Stripe references) are rejected outright. Image
uploads reuse the menu ImgBB utility; only the returned URL is saved.

**Stripe subscriptions** — `GET /vendor/subscription`,
`POST /vendor/subscription/create-checkout-session` (vendor JWT; 409 if
Premium already active; atomic reservation prevents parallel sessions),
`PATCH /vendor/subscription/cancel`, `GET /vendor/subscription/transactions`,
and `POST /api/stripe/webhook` — mounted **before** `express.json()` with
route-specific `express.raw()` so `constructEvent` receives the raw body.
The configured Price is a **one-time $20 USD** price: Checkout runs in
`payment` mode and a verified paid webhook grants one year of Premium
(`subscriptionPlan: 'premium'`, `subscriptionExpiresAt` = +1 year). If the
Price is changed to a recurring one, Checkout automatically uses
subscription mode and the `customer.subscription.*` / `invoice.*` webhook
handlers keep plan/expiry in sync. Premium is activated **only** by
signature-verified webhooks — never by redirects or client input.
Idempotency is enforced with unique sparse indexes on
`stripeSessionId`/`stripeEventId`/`stripeInvoiceId` in `transactions`;
admin transaction APIs are read-only (no mutation endpoint exists).

**Admin** — `GET /admin/dashboard/stats` (users by role, menu by status,
transactions by status), `GET /admin/users` (`search`, `role`, `page`,
`limit`; explicit safe projection — no auth fields), `GET /admin/users/:id`,
`PATCH /admin/users/:id/block` (cannot block self/admins),
`GET /admin/transactions` (`search`, `status`, `plan`, pagination),
`GET /admin/transactions/:id`.

**Identity** — `GET /auth/me` returns the trusted DB user for the JWT subject.

## Deployment notes

- Set `AUTH_ISSUER`/`AUTH_JWKS_URL` to the deployed client's origin and
  `FRONTEND_URL`/`CLIENT_URL` to the deployed frontend origin (CORS allowlist).
- Stripe: use test keys/prices for staging; create a Dashboard webhook
  endpoint for `POST <this-host>/api/stripe/webhook` (events:
  `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  `checkout.session.expired`, `checkout.session.async_payment_failed`,
  `charge.refunded`, plus the subscription/invoice events above) and put its
  signing secret in `STRIPE_WEBHOOK_SECRET`. Do not switch to live mode until
  a live Price + webhook pair is configured.
- MongoDB Atlas must allow the server's egress IP; the client and server
  must point at the same database.
