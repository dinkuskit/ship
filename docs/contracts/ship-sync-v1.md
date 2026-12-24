# The order handoff: the Ship plugin's private `sync` route (v1)

The store's own code (its host Worker, on a timer) carries paid orders from
Commerce to Ship and bought labels back. Only the Ship plugin talks to
`ship.dinkuskit.com` (or [the store's own Ship](../self-hosting.md)), with Ship's own store key, so Commerce needs no connection
and no network access, and checkout never waits for Ship. When Ship is down,
sales continue and labels wait.

```text
Commerce  fulfillment { op: "pending" }  -> orders Ship has not taken (at most 8)
Ship      sync { orders }                -> { status, taken, labels, done }
Commerce  fulfillment { op: "settle", labels, taken }
                                         -> completes each order whose version is exactly the label's,
                                            stops offering the versions in taken, returns { done }
Ship      sync { done }                  -> acknowledges those labels
```

## Who may call it

`sync` in `src/plugin.ts` is private (`public: false`, `plugins:manage`), takes
POST only, and refuses every call that carries a signed-in person, an
Administrator or an API token included. Over HTTP EmDash lets only a signed-in
person reach a private route, so a call with nobody is the store's own code. This
is the gate Courier's doors use.

The code and status below are the ones the door sets. EmDash's sandbox passes on only
the message, so the message carries the code: a sandboxed plugin's `STORE_ONLY` or
`BAD_SYNC_REQUEST` arrives as `ROUTE_ERROR` with that message, `400` over HTTP and
without a status in-process, as with Courier's doors. EmDash's Node sandbox puts
`Plugin dinkus-ship:<version> route sync failed: ` in front, so look for the code in
the message, not at its start.

| Code | Status | When |
| --- | --- | --- |
| `STORE_ONLY` | 403 | The call carries a signed-in person. |
| `METHOD_NOT_ALLOWED` | 405 | The call is not a POST. EmDash answers this first, in-process too. |
| `BAD_SYNC_REQUEST` | 400 | The input is not the shape below. Nothing was read or sent. |

## Request

| Field | Meaning |
| --- | --- |
| `orders` | At most 8 order versions. Each needs `orderId` and `version`; the rest is the `dinkuskit.commerce.ship-order/v1` record ([service/README.md](../../service/README.md)): `number`, `status`, `test`, `shipTo`, `completed`, `storeName` and `lines[]` with `catalogItemId`, `name`, `quantity`, `weightOz`, `options`, `unitPrice` and `fulfillment` (`"physical"` or `"digital"`). |
| `done` | At most 8 label `eventId`s that Commerce has settled. |
| `poll` | `true` reads bought labels when there is no order to send. |

With no orders, no `done` and no `poll`, Ship is not called at all: `{}` and
`{ orders: [] }` cost nothing. **The caller sends `poll: true` on its own idle
cadence (every 5 minutes); without it, a label bought while no order is pending is
never read.**

The plugin sends Ship only the fields named above. It drops `digital` lines, takes
an order with no other lines without calling Ship, and always sends
`email: null`, whatever it was given: Store emails sends the one shipping email, and
Ship records `no_recipient`.

## Answer

| Field | Meaning |
| --- | --- |
| `status` | `ok`; `not_connected` or `reconnect` (an Administrator presses Connect on the Shipments page); `unavailable` (Ship or DinkusKit.com could not finish). |
| `taken` | `{ orderId, version }` for each version sent that Commerce need not offer again: Ship has that version or a newer one, or has said it can never label it (not a US address, for example). |
| `labels` | At most 8 labels, oldest first: `{ eventId, orderId, version, carrier, tracking }`. `version` is the exact order version the label was bought for. |
| `done` | The event ids Ship confirmed as acknowledged. |

An outage, a missing connection or a refused key is an answer, never an error, and
`taken`, `labels` and `done` always hold what did go through. **Use them whatever
`status` says.** Everything else is simply sent again.

## What the caller must do

- **Pass the exact version on.** Commerce completes an order only when the label's
  `version` is the order's version at the moment of the write. A label bought before
  an address correction completes nothing.
- **Mark an order taken only at the version in `taken`.** If the order changed in the
  meantime, it is still pending.
- **Put every label Commerce has decided on in `done`**, not only those that completed
  an order: also a label for an older version, for an order already Completed, or for an
  order Commerce does not have. Ship lists the oldest unacknowledged labels first, so
  eight undecided ones would hold back every later label.
- **Leave out of `done` a label Commerce could not decide on**, such as after a failed
  read. An acknowledged label is never listed again.
- **Offer an order again when it is Completed.** Completing raises its version, and Ship's
  pages show it as Completed only once they have that version.

## Repeats, late calls and order

Nothing is kept in the plugin. Hosted Ship decides:

- the same order version again changes nothing that matters, and an older version
  arriving late never replaces a newer one;
- a label is listed with the same `eventId` until it is acknowledged, and an
  acknowledgment repeated, late or for an unknown id is still a success;
- no call to `sync` ever buys, changes or cancels a label.

One caller per order: a store must not run an older Commerce that still pushes orders
to Ship itself beside this handoff, since that one sends the shopper's email address.

## Limits

EmDash's sandbox allows 30 calls and 30 seconds per invocation. A full request (8
orders, 8 acknowledgments, the label list) takes at most 28 calls, including a kept
pass that Ship refuses twice. Hosted Ship gets 20 seconds in all, then the answer is
`unavailable`. Work goes in this order: acknowledgments, labels, orders. The first
failure stops the call, except that an order Ship alone fails on (`INTERNAL`) or
refuses for good does not hold up the others.

## The pass

The plugin trades its store key at `https://dinkuskit.com/api/store-passes` for a
5-minute pass with `scope: "ship:orders"`, `audience: "dinkus-ship"`, and keeps it for
a minute in its KV, apart from the Shipping page's `ship:admin` pass. DinkusKit.com
must allow `ship:orders` for Ship's key; until it does it answers `scope_not_allowed`
and `sync` answers `unavailable`.
