# The order handoff: the Ship plugin's private `sync` route (v1)

The store's own code (its host Worker, on a timer) carries paid orders from
Commerce to Ship and bought labels back. Ship keeps both in the store's own
EmDash storage and talks only to Pitney Bowes, so Commerce needs no network
access and checkout never waits for Ship. The request and the answer are the
same as in 0.4.0 and 0.5.0, where the plugin passed them on to hosted Ship.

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
| `orders` | At most 8 order versions. Each needs `orderId` and `version`; the rest is the `dinkuskit.commerce.ship-order/v1` record: `number`, `status`, `test`, `shipTo`, `completed`, `storeName` and `lines[]` with `catalogItemId`, `name`, `quantity`, `weightOz`, `options`, `unitPrice` and `fulfillment` (`"physical"` or `"digital"`). |
| `done` | At most 8 label `eventId`s that Commerce has settled. |
| `poll` | `true` reads bought labels when there is no order to send, and lets Ship ask Pitney Bowes about labels that are due. |

With no orders, no `done` and no `poll`, nothing is read: `{}` and
`{ orders: [] }` cost nothing. **The caller sends `poll: true` on its own idle
cadence (every 5 minutes); without it, a label bought while no order is pending is
never read**, a purchase whose answer was lost is not looked up by itself, and
nobody asks where a parcel is.

Ship keeps only the order's number, version, status, TEST mark, ship-to address and
its lines' name, quantity, weight and options. It drops `digital` lines, takes
an order with no other lines without keeping it, and never keeps the shopper's
email, prices or payment details, whatever it was given: Store emails sends the one
shipping email.

## Answer

| Field | Meaning |
| --- | --- |
| `status` | `ok`, or `unavailable` when Ship could not finish. `not_connected` and `reconnect`, which 0.5.0 and older also gave, are no longer used: a store without Pitney Bowes keys still takes orders. |
| `taken` | `{ orderId, version }` for each version sent that Commerce need not offer again: Ship has that version or a newer one, or has said it can never label it (not a US address, for example). |
| `labels` | At most 8 labels, oldest first: `{ eventId, orderId, version, carrier, tracking }`. `version` is the exact order version the label was bought for. |
| `done` | The event ids Ship counts as acknowledged. |

A storage failure is an answer, never an error, Pitney Bowes being down does not change `status`, and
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

Orders are kept by version and labels by event id:

- the same order version again changes nothing that matters, and an older version
  arriving late never replaces a newer one;
- a label is listed with the same `eventId` until it is acknowledged, and an
  acknowledgment repeated, late or for an unknown id is still a success;
- a label whose cancellation is unconfirmed is held back until that is settled, and a
  cancelled one is never listed;
- a label for a manual shipment is never listed: Commerce has no such order;
- no call to `sync` ever buys or cancels a label. `poll` may record one Pitney Bowes
  sold earlier, and it is listed from the next call on.

## Limits

EmDash's sandbox allows 30 calls and 30 seconds per invocation. A full request (8
orders, 8 acknowledgments, the label list) takes at most 27. Work goes in this order:
acknowledgments, labels, orders, and then, with `poll: true`, Pitney Bowes: the labels
due longest come first, each one begins only while at least 6 calls are left and under 12
seconds have passed, and the rest wait for the next poll.

Ship asks where a label is every 6 hours until it is delivered, for at most 45 days. It
looks a lost purchase up after a minute and then less and less often, until Pitney Bowes
can no longer tell, 24 hours later. None of that ever buys a label.
