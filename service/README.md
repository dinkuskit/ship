# DinkusKit Ship service

The hosted Ship service for ship.dinkuskit.com. It runs as a Cloudflare Worker with one SQLite Durable Object per store, like the Payments and Coupons services. GrillTrack decisions: `ship-hosted-service-001`, `ship-order-intake-001` `ship-test-sandbox-labels-001` and `ship-owner-pb-account-001` (approved by Ronald; their ledger records land in a follow-up PR).

**The Ship plugin stopped calling this service after 0.5.0** and uses the store's own Pitney Bowes keys instead. The service stays for stores on older versions; "the Ship plugin" below means those.

Status: order intake, the owner's label page, Pitney Bowes sandbox labels (prices, buy, cancel for a refund, for real orders and TEST orders alike), owners connecting their own PB postage accounts, and the shipped email are built. Not built yet:

- live Pitney Bowes postage: Ship talks only to PB's sandbox, and its sign-up link opens PB's sandbox Merchant Portal. Going live switches both to production.

ship.dinkuskit.com runs this service on the Pitney Bowes sandbox. TEST orders get sandbox labels there once a version with them is deployed.

## The order handoff

The Ship plugin's private `sync` route makes these calls for the store ([docs/contracts/ship-sync-v1.md](../docs/contracts/ship-sync-v1.md)). An older Commerce that still calls Ship itself uses the same three. Every call carries `Authorization: Bearer <pass>`. The pass is a store pass from DinkusKit.com:

- ES256, checked against `ACCOUNT_JWKS_URL`;
- issuer `ACCOUNT_ISSUER`, audience `ACCOUNT_AUDIENCE` (`dinkus-ship`);
- scope `ship:orders`;
- at most an hour old.

The store is the pass's `site_id`, never anything in the request.

| Call | Answer |
| --- | --- |
| `POST /v1/orders` with one `dinkuskit.commerce.ship-order/v1` record | `200 { orderId, version }` once Ship has this version or a newer one. `422` when Ship can never label this version: a country other than US, or a record that doesn't match the schema. |
| `GET /v1/labels` | `200` with labels Commerce has not acknowledged, oldest first, at most 100: `[{ eventId, orderId, version, carrier, tracking }]`. `?limit=` from 1 to 99 lists fewer, and only the labels listed are recorded as seen; anything else is the full 100. |
| `POST /v1/labels/ack` with `{ eventId }` | `200`. A repeat, or an id Ship never issued, is still a success. |
| `GET /` | The service name as plain text |

Other failures:

- `401` for a missing or invalid pass;
- `403` for a pass without `ship:orders` or a usable `site_id`, or (`STORE_NOT_SERVED`) when `SHIP_STORE_IDS` is unset, empty, or does not list the store (or exact `*` for hosted multi-tenant mode);
- `413` for a body over 256 KiB;
- `503` until the three `ACCOUNT_*` settings are set.

### What Ship keeps from an order

- `orderId`, `number`, `version`, `status` (`processing` or `completed`), `test` and `completed`.
- `shipTo`: name, line1, optional line2, city, optional region, postalCode, and country `US`.
- `email`, or `null`, as the Ship plugin always sends: Ship then emails nobody about the order.
- `storeName`, optional: the store's EmDash Site title (`ctx.site.name`), used as the shipped email's sender name. A missing or unusable one is dropped and never refuses the order.
- `lines`: catalogItemId, name, quantity, optional `weightOz`, and optional `unitPrice` (`{ currency: "USD", minor }`, the whole cents paid per unit before any order-level discount). Commerce starts sending `unitPrice` in the PR after commerce#98. Optional `options` is the shopper's variant choices as one line, such as `Size: M · Colour: Red` (at most 200 characters, from commerce#264); Ship drops an unusable one rather than refusing the order, and shows it with the item.

Ship drops every other field. Billing address, payment details, totals, tax and phone are never kept.

The latest version of each order wins. An older version arriving late is answered `200` and changes nothing.

Ship keeps an address that a label can't use yet, such as one with no state, and the label page will ask the owner to fix it in Commerce. Fixing it sends Ship a new version.

## What the Ship plugin calls

The Registry plugin `dinkus-ship` (this repository's root) gives the store admin a Shipments page (orders, labels, label history) and a Shipping settings page (ship-from address, Pitney Bowes postage account, reply-to, box sizes) that read from, save to and buy through this service with a `ship:admin` store pass from DinkusKit.com, as the order handoff uses `ship:orders`. The routes, the five-minute print link (`GET /print/{token}`, no sign-in, one label) and the scope DinkusKit.com must issue are in [docs/contracts/ship-plugin-v1.md](../docs/contracts/ship-plugin-v1.md). The plugin keeps no label data; this service stays the one place labels live, and its pages below stay the full path and the fallback.

## Run it

Node 24.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test        # Workers runtime tests (vitest with @cloudflare/vitest-plugin)
npm run build   # wrangler deploy --dry-run
```

## The owner's label page

Commerce's "Create shipping label" opens `https://ship.dinkuskit.com/stores/{site_id}/orders/{orderId}`.

- **Sign-in:** Sign in with DinkusKit.com. DinkusKit.com's side is merged in dinkuskit/dinkuskit#31 (`src/account/ship-sign-in.ts`); the shared contract is the project's `ship-hosted/signin-contract.md`. Owners and employees with label permission get in.
  - Ship sends the browser to `ACCOUNT_SIGNIN_URL?site_id&state&code_challenge&code_challenge_method=S256`; DinkusKit.com returns to the fixed `https://ship.dinkuskit.com/auth/callback` with `code` and `state`, or `error` (`access_denied`, `store_unavailable`, `ship_not_enabled`, `invalid_request`).
  - Ship posts `{ code, code_verifier }`, later `{ grant_type: "refresh_token", refresh_token }`, to `ACCOUNT_TOKEN_URL` and gets `{ access_token, token_type, expires_in: 300, refresh_token }`. The access token is an ES256 pass: audience `dinkus-ship`, scope `ship:labels`, `site_id`, `sub`, `uid`, `email`. Every refusal is `400 invalid_grant`; `503` means DinkusKit.com cannot sign right now.
  - Ship stays signed in for as long as the person stays signed in to DinkusKit.com: the browser cookie names a session kept in the store's Durable Object with the rotating refresh token, and Ship checks again at least every 5 minutes. A `4xx`, or a pass that fails its signature or claim checks, signs Ship out. Anything else (a `5xx`, a key set that won't load, a timeout) is treated as DinkusKit.com being down: Ship keeps the session for at most 20 minutes after the last good check and never extends it.
- **Pages:** orders waiting to ship; one order with box, weight (items plus box, editable) and service (USPS Ground Advantage by default, Priority Mail, Priority Mail Express); Buy label, Print (PDF), Cancel label.
- **Real orders** get a USPS label from Pitney Bowes, paid from the store's own PB postage account (decision 2a: DinkusKit holds one PB developer account; each store owner has an Individual Postage Account under it). Sandbox only for now.
  - **Connecting the owner's account** (Settings, Postage): the box says up front that real labels need the owner's own PB postage account, charged to their own card by PB. "Create your Pitney Bowes account" opens PB's sign-up under DinkusKit's developer id (`/create/accountInfo?developerID=`), filled in from the owner's DinkusKit.com email and the ship-from address. PB has no link back, so the owner returns and enters their PB username and password once; Ship sends them to PB (`POST /shippingservices/v1/developers/{developerId}/merchants/credentials`) and keeps only the account's Shipper ID, company, email and the last four characters of the postage account number, never the password. An account that is not active, or has no working payment method, is not connected. "Disconnect" removes it; labels already bought stay and can still be cancelled. The plugin's Shipping settings page connects and disconnects the same way through `POST /v1/admin/settings/postage` (recording `admin:<email>` as who connected it), with the sign-up link filled in from the store admin's email.
  - Until an account is connected, a real order's page asks the owner to connect one, and prices and labels are refused without calling PB. TEST orders never need an owner account: their sandbox labels are paid by PB's sandbox test merchant (`PB_SHIPPER_ID`).
  - "See prices" asks PB what each service costs for the chosen box and weight (`POST /shippingservices/v1/rates`). PB service ids: Ground Advantage `UGA` and Priority Mail `PM` (both with free Delivery Confirmation, since PB refuses an untracked package), Priority Mail Express `EM`; parcel type `PKG`; letter-size PDF.
  - "Buy label" sends `POST /shippingservices/v1/shipments` with a new `X-PB-TransactionId` and the store's `SHIPPER_ID`. Ship keeps a copy of the PDF, because PB's link lasts about a day, and queues the tracking number for Commerce. If the original link expires before Ship saved a copy, Print falls back to Pitney Bowes's Reprint Shipment endpoint (`GET /shippingservices/v1/shipments/{id}?carrier=USPS`, up to PB's three-reprint limit, never buying a new label) and caches the PDF once retrieved. An answer with a shipment id, tracking number and price is a bought label. If its PDF link is on a host Ship does not list (`isLabelUrl` in `src/pitney.ts`), Ship records the label, never opens the link, and logs `ship pitney label link not opened` with the host.
  - PB answering with a refusal (for example, not enough postage) buys nothing; the owner sees PB's reason. If PB's answer is lost, Ship does not know whether it bought a label. The next press of "Buy label" looks the purchase up by its transaction id first (`GET /shippingservices/v1/shipments?originalTransactionId=`). If PB has no record, Ship asks the owner before buying a new one. PB answers that lookup for 24 hours only, so the store's alarm also asks during that time and records a label it finds. After 24 hours "not found" means unknown: the owner has to confirm they checked their PB transactions. A replaced purchase moves to the `replaced_purchases` table, which keeps its transaction id.
  - "Cancel label" voids it with PB (`DELETE /shippingservices/v1/shipments/{id}?cancelInitiator=SHIPPER`). USPS refunds the postage account within about 14 days. Cancelling never changes the Commerce order. A label USPS shows in transit, out for delivery or delivered is not cancelled, and PB is not asked.
- **TEST orders** stay TEST everywhere and never get live postage.
  - While Ship runs on the Pitney Bowes sandbox (`PB_ENVIRONMENT=sandbox` with every PB setting below), a TEST order gets a free PB sandbox label: real sandbox prices, a PB shipment, PB's own PDF and tracking number, and a void with PB when cancelled. Nothing is charged. The page tags it "TEST SANDBOX".
  - The owner can press "Make practice label instead", and with PB off or set to anything but the sandbox every TEST order gets one: a PDF marked "TEST - NOT POSTAGE" with a TEST tracking number, made without calling Pitney Bowes.
  - Either way the label goes to Commerce through `GET /v1/labels`, so the TEST order becomes Completed with that tracking number.
- **Settings:** ship-from address, the owner's box sizes, and the shipped email's reply-to address (filled with the first signer-in's email). The sender name is the store's EmDash Site title, which Commerce sends as `storeName`.
- **Shipped email:** each time Commerce sends an order as Completed (by a Ship label or by the owner's Complete order), Ship emails the shopper once from `SHIP_EMAIL_FROM` (orders@dinkuskit.com). The sender name is the store's Site title and replies go to the reply-to address. The email holds the order number, carrier and tracking number, with a USPS tracking link for USPS. It never lists items and says "shipped", not "delivered".
  - Once per completion: the key is the order id plus `completed.at`. A repeat or newer version of the same completion sends nothing more. An order moved back to Processing and completed again sends a new email, and one moved back before the email went out gets none.
  - An order with `email: null` emails nobody, TEST orders included, and the order page says so: Store emails sends the shipping email.
  - Other TEST orders email the owner's reply-to address, never the shopper. Orders completed before the store first sent Ship anything (allowing 15 minutes for clock differences) get no email.
  - Sending runs on the store's Durable Object alarm. When the email service fails, Ship tries again after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours and 12 hours, then gives up. A failed email never changes the order. The order page shows whether the email went out.
- Forms are accepted only from Ship's own pages (`Origin` check); pages send a strict Content-Security-Policy.

## Deploy settings (for Ronald's deploy agents, on his go)

Deploy with `npx wrangler deploy --name dinkus-ship --keep-vars`. `wrangler.jsonc`
lists no vars on purpose: `--keep-vars` keeps only the variables the config does
not mention, so any var listed in the file, even as `""`, would overwrite the live
value. The vars below live in the Cloudflare dashboard and survive every deploy.

- **Vars:**
  - `ACCOUNT_ISSUER=https://dinkuskit.com/account`
  - `ACCOUNT_AUDIENCE=dinkus-ship`
  - `ACCOUNT_JWKS_URL=https://dinkuskit.com/account/.well-known/jwks.json`
  - `ACCOUNT_SIGNIN_URL=https://dinkuskit.com/account/ship-sign-in`
  - `ACCOUNT_TOKEN_URL=https://dinkuskit.com/api/ship-sign-in/token`
  - `SHIP_STORE_IDS=*` (explicit multi-tenant opt-in for hosted `ship.dinkuskit.com`; unset or empty fails closed and serves no stores)
- **Secret:** `SHIP_SESSION_SECRET`, 32 or more random characters, set with `wrangler secret put`. The label page answers 503 until it and the two sign-in URLs are set.
- **Shipped email:** var `SHIP_EMAIL_FROM=orders@dinkuskit.com` and the `EMAIL` send_email binding (already in `wrangler.jsonc`), with Cloudflare Email Service sending for dinkuskit.com as DinkusKit.com's own sign-in emails do. Until the var is set, completions wait and nothing is sent. Once it is set, waiting emails go out on Commerce's next call to Ship; anything waiting more than 3 days is dropped.
- **Route:** `ship.dinkuskit.com`. Keep `global_fetch_strictly_public` enabled so token and JWKS requests reach the DinkusKit.com Worker on the same zone. Token exchange uses manual redirect handling and rejects non-2xx replies without forwarding the sign-in code.
- **Pitney Bowes (sandbox):** var `PB_ENVIRONMENT=sandbox`, and secrets `PB_API_KEY`, `PB_API_SECRET` (DinkusKit's PB developer keys) and `PB_SHIPPER_ID` (the sandbox's test merchant), set by Ronald with `wrangler secret put`. They never go in this repository. Until all four are set, real orders cannot get labels and TEST orders get practice labels. Var `PB_DEVELOPER_ID` (DinkusKit's PB developer id, from PB Developer Hub > Profile) turns on owners' sign-up link and connect form. Live postage is not built: it needs Ronald's word and PB's live keys, and PB may charge owners a subscription fee (asked, not yet answered).

- **Tracking updates (ship-tracking-001):** secrets `PB_TRACKING_USER` and `PB_TRACKING_PASSWORD`, the username and password Ronald gives Pitney Bowes for its webhook (see docs/pitney-tracking-webhook.md), set with `wrangler secret put`. `POST /v1/tracking/pitney` answers 503 until both are set. The deploy also applies Durable Object migration `v2` (the `TrackingIndex` class) and the daily cron `0 14 * * *` from `wrangler.jsonc`; `--keep-vars` does not affect either. Tracking only ever reports on live labels, so nothing shows until a store buys production postage.

## On your own Cloudflare account

[docs/self-hosting.md](../docs/self-hosting.md) has the steps, with `wrangler.self-host.jsonc`
(`npm run build:self-host` is its dry build). When `SHIP_STORE_IDS` is unset or empty,
Ship fails closed and refuses every store (except an isolated sandbox deployment pinned to
`SHIP_SITE_ID`). Hosted multi-tenant Ship must explicitly set `SHIP_STORE_IDS=*` in its
dashboard vars; self-hosted deployments list only their own comma-separated Store IDs (any
`*` entry mixed into a list is ignored).

## Isolated TEST recipient preparation

See [the isolated sandbox contract](../docs/contracts/isolated-ship-sandbox-v1.md)
and `wrangler.sandbox.jsonc`. Its single allowed order ID starts empty. Resource,
secret, configuration and deployment activation remain separate owner gates.
The deployment entry is `src/entry.ts`; `src/worker.ts` also exports test helpers
and is not the deployment entry. After the two dry builds, `npm run verify:entry`
starts the actual `dist/entry.js` and `dist-sandbox/entry.js` bundles with local
SQLite Durable Objects, synthetic signed passes and blocked external network.
