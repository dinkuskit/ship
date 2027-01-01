# What the Ship plugin calls (v1)

> **Only for plugin 0.5.0 and older.** Since then the plugin calls Pitney Bowes itself
> with the store's own keys and never calls hosted Ship ([guide](../guide.md)). This stays as the contract hosted Ship keeps for those stores.

GrillTrack `ship-registry-plugin-001` (locked 19 Oct 2026, [the decision](../decisions/ship-registry-plugin.md)).
This is the wire contract between the Registry plugin `dinkus-ship` (built from
this repository's root) and the hosted Ship service at `https://ship.dinkuskit.com`
(`service/`). The plugin keeps no label data: every click reads from, or buys
through, Ship.

A store that mounts the plugin itself can name its own Ship service in the
`serviceOrigin` setting ([how](../self-hosting.md)); every Ship route and print link
below is then on that address. The Registry listing does not declare the setting, and
the DinkusKit.com addresses are the same for every store. Ship fails closed unless
`SHIP_STORE_IDS` explicitly opts into hosted multi-tenant mode (`*`) or lists the
store's ID, answering `403 STORE_NOT_SERVED` to any unlisted store's pass (or any
pass when `SHIP_STORE_IDS` is unset or empty).

## Who talks to whom

```
 Store admin (EmDash)                    DinkusKit.com                      Ship (ship.dinkuskit.com)
 ┌──────────────────────┐  store key     ┌──────────────────┐              ┌──────────────────────────┐
 │ Ship plugin          │──────────────▶ │ POST /api/       │              │ /v1/admin/...            │
 │ Shipping page        │ ◀─ 5-min pass ─│   store-passes   │              │ orders, prices, labels,  │
 │                      │──── ship:admin pass ───────────────────────────▶ │ cancel, print-link       │
 │ "Print label"        │ ◀── label + print link (5 minutes) ─────────────│                          │
 └──────────────────────┘                                                  └──────────────────────────┘
          │ new browser tab                                                           ▲
          └────────────── GET /print/{token}, no sign-in, this one label only ────────┘
```

- The store key `dk_store_…` goes only to DinkusKit.com, never to Ship: to
  `https://dinkuskit.com/api/store-passes` for passes, and once, from the
  `plugin:uninstall` hook, to `https://dinkuskit.com/api/store-keys/cancel`
  (connect-uninstall-cancels-key-134). The cancel sends `{ site_id }` with the key as
  Bearer and deletes only Ship's own key; the store, the other plugins' keys and the
  Ship grant stay, so installing Ship again shows Finish setup. The plugin trades it for a 5-minute pass with
  `scope: "ship:admin"`, `audience: "dinkus-ship"`, keeps the pass in its own
  plugin KV beside a SHA-256 fingerprint of the key, and reuses it for later
  clicks only while the pass is under a minute old (its `iat`), has at least
  30 seconds left, and the plugin still has the same key. So a burst of
  clicks shares one trade, and a Disconnect or a Ship turned off at
  DinkusKit.com stops clicks within a minute (ship-pass-reuse-001). It uses a
  pass only when its `iss`, `aud`, `site_id`, `scope` and `exp` are what it
  asked for; a kept pass Ship answers 401 to is dropped and the call retried
  once on a fresh one.
- The plugin gets its Store ID and its own store key from **Connect to DinkusKit**
  (store-connect-per-plugin-key-080, store-connect-flow-081), never from a paste.
  An Administrator presses Connect on the Shipping page; the plugin starts a
  protocol-2 connection (`client_id: "dinkus-ship-emdash"`, `service: "ship"`,
  PKCE S256, callback `/_emdash/admin/plugins/<installed id>/shipping`), serves the
  receipt on its one public route, `store-proof`, while that Connect waits, and
  polls `/api/store-connections/token` on Check or page load. The business owner
  approves at DinkusKit.com; the answer is `{ store_key, site_id }`, saved in
  the encrypted `connection` setting in place of the verifier. No other plugin has
  to connect first: DinkusKit.com makes the store when it does not know it yet.
  A key DinkusKit.com no longer knows (`invalid_store_key`, `site_mismatch`), or a
  store where Ship is off (`service_not_enabled`), shows **Connect again**.
- Connecting turns Ship on for the store (store-connect-ship-on-at-setup-126); the
  owner's **Disconnect Ship** under Your stores turns it off. There is no separate
  Ship switch.
- **Finish setup** (store-connect-approve-once-125): before Connect, the page asks
  `POST /api/store-connections/lookup` (`{ protocol_version: 2, client_id, service,
  site_origin, callback_uri }`). When it answers `{ finish_setup: true }` (the
  business already connected this store and the owner has not disconnected Ship),
  an Administrator sees **Finish setup** instead of Connect; Editors see no button.
  The press starts the same protocol-2 Connect, then sends
  `POST /api/store-connections/finish` with `{ client_id, connection_id,
  code_verifier }`. DinkusKit.com reads the receipt on `store-proof` as for Approve
  and answers `{ store_key, site_id }` with no second Approve, turns Ship on and
  emails the owner. `owner_approval_required` falls back to the Approve link and
  **Check**; any other refusal saves nothing.
- **Connected-to line** (connect-shows-siblings-133): the orders list trades the key
  for a pass with `scope: "store:connection"`, `audience: "dinkuskit"` and reads
  `GET https://dinkuskit.com/api/store-connection` with it, which answers
  `{ business, site_origin, plugins }`. The page names the business and the
  plugins; on any failure the line is left off.
- Upgrading from 0.2.1 (store-connect-no-paste-082): pasted keys retire, so the
  old `siteId` and `storeKey` settings are never used or sent. A store that
  still has the old Store ID shows why it must Connect once; the plugin reads only
  that plain Store ID, never the old key. When Connect finishes both old settings
  are deleted.
- Ship verifies the pass as it verifies Commerce's (`service/src/auth.ts`); the
  store is the pass's `site_id` and nothing in the request can name another.

## The scope DinkusKit.com must issue

`POST /api/store-passes` with body `{ site_id, scope: "ship:admin", audience: "dinkus-ship" }`
must sign a pass exactly like the `ship:orders` one, under the store's existing
**Ship** grant (on once Ship connects, off after the owner's Disconnect): same issuer, audience, `site_id`,
`site_origin`, 5-minute life. This is a `dinkuskit/dinkuskit` change
(`STORE_PASS_SERVICES` in `src/account/config.ts`, plus the lookup in
`src/account/store-passes.ts`, which today finds a service by scope and audience).
Until it lands, the plugin's every click answers "DinkusKit.com refused to sign a
pass (400)".

## Routes (scope `ship:admin`)

Every call carries `Authorization: Bearer <pass>`, JSON in and out, `cache-control: no-store`.
Errors are `{ error: { code, message } }` with the status Ship's own page would
give; the plugin shows `message` as it is.

Every call also carries `x-ship-admin-page: https://<store>/_emdash/admin/plugins/<pluginId>/shipping`,
the store admin's Shipping page, which the plugin derives from the admin API URL
EmDash calls it on. Ship keeps it only when the page is on the origin DinkusKit.com
signed into the pass (`site_origin`) and has that exact path, with no query string.
It is what the forward below lands on. Every call also carries
`x-ship-admin-user: <email>`, the store admin whose page load it is, as EmDash
attests them (`routeCtx.user.email`, lower-cased). Ship keeps the emails it has
seen for a week (at most 50) and compares them without case: they decide whom
the forward below is for.

| Call | Answer |
| --- | --- |
| `GET /v1/admin/orders` | `200 { orders: Row[], settings: Settings, open: string \| null }`: every order Ship has for the store, Processing first, newest first, at most 200, as short rows (below) so the answer stays small whatever the orders hold. `open` is the `orderId` Ship just forwarded this same admin here for (below), given once to a call naming that admin's email and then forgotten, and `null` for anyone else; the plugin opens that order instead of the list. |
| `GET /v1/admin/orders/{orderId}` | `200 { order: Order, settings: Settings }`; `404 NOT_FOUND` when Commerce has not sent the order. |
| `POST /v1/admin/orders/{orderId}/prices` with `{ version, boxId, weightOz }` | `200 { prices: { GA, PM, EM } }` in cents, `null` for a service Pitney Bowes refused for this package. Refusals as on Ship's page: `409 ORDER_CHANGED`, `ALREADY_COMPLETED`, `ALREADY_LABELED` (any unresolved `bought` label on any version of the order), `CANCEL_UNCERTAIN` (any unresolved `cancel_pending` label on any version of the order), `ADDRESS_PROBLEM`, `NO_SHIP_FROM`, `TEST_ORDER`; `503 POSTAGE_NOT_CONNECTED`. |
| `POST /v1/admin/orders/{orderId}/labels` with `{ version, boxId, weightOz, service, by, kind?: "practice" \| "sandbox", intent?: "buy", buyAgain?: string, retryTransactionId?: string }` | `201 { label: Label }`. `by` is who pressed the button (the admin's email, kept as `admin:<email>` in `createdBy`). Purchases have the same refusals as prices (including cross-version `409 ALREADY_LABELED` and `409 CANCEL_UNCERTAIN`), plus `409 TEST_ORDER` for an explicit practice or sandbox request on a live order, `409 LABEL_PACKAGE_CHANGED` if the ship-from no longer matches the replacement approval or the box changes during the carrier check, `409 LABEL_IN_PROGRESS` while a purchase or lookup owns the attempt, `409 CHECK_PITNEY_BOWES` or `409 LAST_LABEL_UNVERIFIED` with `error.retryTransactionId`, `409 LABEL_ATTEMPT_CHANGED`, `409 LABEL_FORM_EXPIRED`, `502 PITNEY_BOWES_NO_ANSWER`. |
| `POST /v1/admin/labels/{labelId}/cancel` | `200 { labelId, refund }`; `404 NOT_FOUND` for no live label; `409 LABEL_IN_USE` for a `bought` label whose delivery state is `in_transit`, `out_for_delivery` or `delivered`, with nothing sent to Pitney Bowes and nothing changed (a `cancel_pending` label can still be checked); `422 PITNEY_BOWES_REFUSED` only when Pitney Bowes proves the shipment is still live (the void window has passed), which returns the label to `bought`; `503 POSTAGE_NOT_CONNECTED` when no cancel was sent; `503 CANCEL_UNCERTAIN` when the cancel was sent and Pitney Bowes gave no confirmed answer, returned 401/403, or returned a refusal that does not prove the label is still live (ship#119) — the label is persisted as `cancel_pending` before contacting Pitney Bowes so concurrent Commerce polls or restarts never leak voided tracking, `GET /v1/labels` holds its unacknowledged event back from Commerce, and calling cancel again ("Check cancellation") asks Pitney Bowes once more: a confirmed or already-cancelled answer finishes the cancel, an answer that proves the label is still live makes it `bought` again, and anything else leaves `cancel_pending` and keeps the event held back. Cancelling never changes the Commerce order, and an event Commerce already acknowledged is never rewritten. |
| `POST /v1/admin/labels/{labelId}/print-link` | `200 { url, expiresAt }`: `https://ship.dinkuskit.com/print/{token}` opens this one label's PDF for 5 minutes with no sign-in. `404 NOT_FOUND` for a label the store does not have; `503 CANCEL_UNCERTAIN` while the label's cancellation is unconfirmed (ship#119), with a message telling the merchant to press Check cancellation; `409 LABEL_CANCELLED` for a cancelled label. |
| `GET /print/{token}` (no pass) | The PDF inline (`application/pdf`, `private, no-store`, `referrer-policy: no-referrer`); `410` for an expired, foreign or altered link, or when the label's original 24-hour Pitney Bowes PDF link expired before Ship saved a copy and Pitney Bowes can no longer reprint the shipment (Ship falls back to `GET /v1/shipments/{shipmentId}` on demand up to Pitney Bowes's three-reprint limit, saves the PDF once retrieved so later prints serve from Ship with zero carrier calls, and never buys a new label); `503` while Pitney Bowes's copy cannot be fetched yet, or while the label's cancellation is unconfirmed — the page says Cancellation not confirmed and tells the merchant to press Check cancellation, even for a link issued before the cancel started; `409` for a cancelled label, whose PDF is never served. |
| `GET /v1/admin/labels?before=` | `200 { labels: HistoryLabel[], next: string \| null }`: every label the store bought or cancelled, newest first, 50 at a time (ship-settings-in-admin-129). `before` is the previous answer's `next`; anything else is `400 INVALID_INPUT`. `HistoryLabel` is a `Label` with the order's `number`. |
| `GET /v1/admin/settings` | `200 { settings: SettingsPage }` (below). |
| `POST /v1/admin/settings/ship-from` with `{ name, company?, line1, line2?, city, region, postalCode }` | `200 { settings: SettingsPage }`, or `400 INVALID_INPUT` with what is wrong, as on Ship's own Settings. |
| `POST /v1/admin/settings/reply-to` with `{ replyTo }` | The same. |
| `POST /v1/admin/settings/boxes` with `{ name, lengthIn, widthIn, heightIn, weightOz }` | `201 { settings: SettingsPage }`, or `400 INVALID_INPUT`. |
| `POST /v1/admin/settings/boxes/{boxId}/remove` | `200 { settings: SettingsPage }`. |
| `POST /v1/admin/settings/postage` with `{ username, password }` | `200 { settings: SettingsPage }` once Pitney Bowes finds the account (ship-pitney-connect-in-admin-138); `422` when it does not; `409 POSTAGE_SETTINGS_CHANGED` instead of either result if another Connect succeeded or a Disconnect completed during the check; `400 INVALID_INPUT` without `x-ship-admin-user`. The password goes to Pitney Bowes once and Ship keeps neither it nor the username; `connectedBy` is `admin:<email>`. |
| `POST /v1/admin/settings/postage/disconnect` | `200 { settings: SettingsPage }`. A completed Disconnect invalidates any pending Connect check, even if no account was connected. A fresh Connect can still start afterward. |

A fresh postage form sends `intent: "buy"` only when the merchant submits it. Without that intent, an unbound request can check a pending purchase but cannot start a carrier purchase (`409 LABEL_FORM_EXPIRED` when no purchase is pending). Ship cannot tell an old first-buy form from an unchecked old replacement form.

For `CHECK_PITNEY_BOWES`, keep the same order version and copy `error.retryTransactionId` into `buyAgain` only if the merchant checks **Buy a new label**. The ID is an opaque approval for the checked attempt and order revision, not the carrier's transaction ID. Ship also checks the carrier environment and the originating postage account before looking up or replacing a known purchase. If the previous purchase has no account provenance, Ship can recover a positive lookup but a miss returns `409 LABEL_ACCOUNT_UNVERIFIED` without offering replacement. An unticked form sends the ID as `retryTransactionId` with no `buyAgain` or `intent`; that is a lookup, not purchase approval. A concurrent check returns `409 LABEL_IN_PROGRESS` without another lookup. A stale ID or unbound `buyAgain` returns `409 LABEL_ATTEMPT_CHANGED`; a malformed `retryTransactionId` (including empty or `null`) returns `400 INVALID_INPUT`. Neither starts a purchase. Practice labels require explicit `kind: "practice"` without either retry field. If sandbox postage becomes unavailable, Ship refuses the sandbox request rather than making a practice label. Ship's hosted **Check last label** posts only the order version and `intent: "lookup"`; it does not need a current ship-from address, box, weight or service and cannot buy postage. If the ship-from address or selected box changes during a replacement lookup that misses, Ship keeps the unresolved purchase, clears that approval, and asks the merchant to check and review again.

Pitney Bowes finds a purchase by its transaction id for 24 hours only. `CHECK_PITNEY_BOWES` means it answered "not found" within that time. After it, the same miss returns `409 LAST_LABEL_UNVERIFIED`: the label may have been bought. `error.message` tells the merchant to look in their Pitney Bowes transactions. `error.retryTransactionId` works as above, but copy it into `buyAgain` only after the merchant confirms they looked and the label is not there; never show it as "Pitney Bowes has no record". An approval issued before the 24 hours were up is not accepted after them; Ship answers with a new one. Plugins that do not know this code show the message and offer no replacement; hosted Ship's own order page does. Ship also looks up unresolved purchases from the store's alarm while the 24 hours last. That records a label it finds and never buys one.

Update the service before the plugin. Until the plugin is upgraded, merchants can check existing purchases there but must use **Open in Ship** to start or confirm a postage purchase.

Every settings route refuses a field the form does not have (`400 INVALID_INPUT`)
and takes each value as a string of at most 300 characters or a number.

`Row`: `orderId`, `number`, `version`, `status`, `test`, `shipTo`, `addressProblem`,
`items` (one short line, "2 × Demo Mug, 1 × Hat, +3 more") , `itemCount`, `labelStatus`
(`bought` for an unresolved live label on the order across order versions, `cancel_pending`
while its cancellation is unconfirmed, `cancelled` when the last one was, else null)
and `delivery` (the bought label's, below, or null).
`Order`: `orderId`, `number`, `version`, `status` (`processing` or `completed`),
`test`, `shipTo { name, lines[], city, region, postalCode }`, `addressProblem`
(text to show, or null), `lines[] { name, quantity, weightOz }`, `itemsWeightOz`,
`label` (any unresolved `bought` or `cancel_pending` label for the order across order
versions, so Print/Cancel or Check cancellation stay available and no second label is
offered until it is resolved; once Commerce has completed the order, the bought label
it completed with; else null) and `labels[]` (every label, oldest first). `Label` is Ship's label record without the PDF: `labelId`,
`orderId`, `version`, `test`, `service` (`GA`, `PM`, `EM`), `box`, `weightOz`,
`carrier`, `tracking`, `status` (`bought`, `cancelled`, or `cancel_pending` while a
cancellation is unconfirmed), `createdBy`,
`createdAt`, `cancelledAt`, `practice`, `priceCents`, `refund` and `delivery`
(ship-tracking-001): `null` until the carrier's first scan, and always for sandbox
and practice labels, which never move; else `{ state, at, note }` with `state` one of
`in_transit`, `out_for_delivery`, `delivered`, `problem` (delivery attempted,
exception, return to sender, ready for pickup, pickup missed, delayed), `at` the
scan's time as UTC ISO and `note` the carrier's one line on it or null. The plugin
shows `state` as "In transit", "Out for delivery", "Delivered" or "Problem", with the
note on the order's page.
`Settings`: `shipFrom` (boolean), `boxes[]`, `postageConnected`, `testSandbox`.
`SettingsPage`: `shipFrom` (the address, or null), `boxes[]`, `replyTo`, `storeName`,
`postageConnected`, `testSandbox`, `postageAccount` (`{ company, email, accountEnding,
connectedAt }` or null) and `signupUrl` (Pitney Bowes' sign-up page with the ship-from
address and the calling admin's email filled in, or null while Ship cannot connect
owners' accounts). The Shipper ID, who connected the account and DinkusKit's developer
id never cross to the plugin.

The `ship:orders` routes (`/v1/orders`, `/v1/labels`, `/v1/labels/ack`) refuse a
`ship:admin` pass, as the admin routes refuse a `ship:orders` one. The plugin's
private `sync` route calls them with a second pass traded for the same key:
[ship-sync-v1.md](ship-sync-v1.md).

## The print link

The token is Ship's session seal (`SHIP_SESSION_SECRET`, HMAC-SHA-256) over
`{ kind: "print", site, labelId, exp }`, so a session cookie's payload can never
open a label and a print link can never act as a session. Ship mints one per
"open the order" in the plugin; the admin's "Print label" is an ordinary link
that opens it in a new tab. After five minutes the page says to open the order
again, which mints a fresh one.

## The forward from Commerce's "Create shipping label"

Commerce's button opens `https://ship.dinkuskit.com/stores/{site}/orders/{orderId}`.
Once the store's Ship plugin has called with `x-ship-admin-page` in the last 7 days,
that page answers `303` to the store admin's Shipping page for a signed-in Ship
owner arriving from outside Ship (`Sec-Fetch-Site` cross-site, same-site or none:
Commerce's button, or the way back from sign-in) whose DinkusKit.com email the
plugin has sent in `x-ship-admin-user` in the last 7 days, and queues the order for
that person: the next `GET /v1/admin/orders` naming the same email gets it as
`open` (kept for one minute and only for an order Ship has); a call naming anyone
else, or nobody, gets `null` and leaves it waiting. Each admin has their own
waiting order, so two people forwarding at once never erase each other's; a
second order for the same person while one still waits is not forwarded (Ship's
own page shows it), so neither is lost. Signing in on the way to a `?view=full`
page comes back to it in full. Anyone not signed in to Ship
signs in first, as for any of Ship's pages, and queues nothing. An owner the
plugin has not named (a different email on DinkusKit.com than in EmDash, or
someone who has not opened the Shipping page in a week) gets Ship's own order
page, as do Ship's own links and redirects (same-origin), browsers that do not
say where they came from, `?view=full` (the plugin's "Open in Ship" links) and
stores whose plugin has not called in a week, so the two never bounce, nobody
is sent to a page that will not open their order, and a removed plugin falls
back within a week. The list and settings pages are never forwarded
(ship-registry-plugin-001, question 4).

## Tracking updates (no pass)

`POST /v1/tracking/pitney` is where Pitney Bowes sends its tracking updates for
every label bought under DinkusKit's developer account (one address per account),
signed in with Basic username and password (Worker secrets `PB_TRACKING_USER` and
`PB_TRACKING_PASSWORD`; 503 until both are set, 401 otherwise). The body is PB's
`{ trackingEvents: [...] }`; Ship answers `200 { responses: [{ statusCode, errors }] }`
per event, echoing `X-PB-ReferenceId`, so PB resends nothing (it retries other
statuses for 16 hours). Each event's tracking number is looked up in Ship's one
index from tracking number to store and label, written when a live label is bought
and dropped when it is cancelled; unknown numbers answer 404 in their row. A daily
cron (14:00 UTC) asks PB's Track a Parcel about every live label not yet delivered,
for 60 days, to catch a missed update. Neither the plugin nor Commerce calls this.

## What stays on ship.dinkuskit.com

Ship's own pages keep everything the plugin shows, including Settings and the
owner's Pitney Bowes account, as the full path and the fallback when the plugin is
not installed or the store admin is down. Signing up for Pitney Bowes stays on
Pitney Bowes' site, reached through Ship's prefilled link from either page. The
plugin's Shipping settings page and Label history fall back to links to Ship's
own pages while ship.dinkuskit.com answers `404` for the routes above.
