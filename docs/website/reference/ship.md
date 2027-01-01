---
article: reference/ship
title: "Ship"
summary: "Price, buy, print, track and cancel USPS sandbox labels with your own Pitney Bowes account."
audience: "Store owners and developers"
product: "Ship"
version_scope: "Ship {{version}}"
---

Ship makes USPS shipping labels inside the store admin, with your own Pitney Bowes developer account. It works by itself: type in a shipment and buy a label. With [Commerce](/docs/reference/commerce), paid orders also show up in Ship, and tracking numbers go back to them. Commerce owns checkout shipping charges and order records. Ship does not own product stock or payment confirmation.

**Ship uses the Pitney Bowes sandbox only.** Nothing is charged, and no label it makes can be mailed. Live postage is not available yet.

This reference describes the Ship plugin `{{version}}`, released on the EmDash Registry as `dinkus-ship` on {{release_date}} (tag `v{{version}}`).

## What Ship adds

| Page in **Store** | For | What it does |
| --- | --- | --- |
| **Shipments** | Editors and Administrators | Lists shipments, those still to ship first, 50 at a time. Shows USPS prices, and has **Buy label**, **Print label**, **Check tracking**, **Cancel label**, **Create manual shipment** and **Label history**. |
| **Shipping settings** | Administrators | Holds your Pitney Bowes keys, ship-from address and box sizes, and says what is still missing. |

Orders, labels, label PDFs and settings are kept in your store's own EmDash database. Ship contacts two addresses, both Pitney Bowes's sandbox: `shipping-api-sandbox.pitneybowes.com` and `stg-labels-cls.gcs.pitneybowes.com`. It needs no DinkusKit account.

## Set up the plugin

1. Install **DinkusKit Ship** from the plugin Registry.
2. Open **Store > Shipping settings** as an Administrator.
3. Under **Pitney Bowes sandbox**, enter the **API key**, **API secret** and **Shipper ID** of your Pitney Bowes developer account and press **Connect Pitney Bowes**. Ship signs in with the key and secret first and saves nothing if Pitney Bowes refuses them. It cannot check the Shipper ID this way: a wrong one shows up when you ask for prices or buy.
4. Under **Ship from**, save the U.S. return address printed on every label.
5. Under **Box sizes**, add at least one box if you ship Commerce orders. A manual shipment brings its own size.

The page then says **Ready for sandbox labels**.

EmDash encrypts the key and secret, and Ship never shows them again. Leave them empty to keep them when you change only the Shipper ID. **Test connection** signs in again with the saved keys. **Remove keys** deletes them. If a purchase or cancellation is still unconfirmed, settle it first: Ship can only check it with the same account.

## If you used hosted Ship before

Versions up to 0.5.0 connected to DinkusKit.com and kept orders, labels, box sizes and the ship-from address at hosted Ship, or at your own Ship service. This version does not read any of that, and nothing is moved.

Before you update:

1. Buy, print and cancel the labels you still need.
2. Wait until Commerce shows those orders **Completed** with their tracking numbers.

After you update, enter your keys, ship-from address and boxes in **Shipping settings**. Commerce does not offer an order again once Ship has taken it, so an older order shows here only after it changes in Commerce. For one you still want to label, use **Create manual shipment**. The old connection setting stays in your store, unused.

## Create a manual shipment

On **Store > Shipments**, press **Create manual shipment**. Enter the U.S. address, the packed size in inches and the packed weight in ounces, then press **Create shipment**. It opens like an order, ready for **See prices**.

A manual shipment is a TEST shipment, and Commerce never hears about it. **Delete shipment** removes one that never had a label; to correct an address, delete it and create it again.

## Buy a label

**Check payment first.** In Commerce, open **Orders** and press **Inspect #N** for the same order number. If the payment shows **Voided**, **Refunded**, **Disputed** or **Dispute lost**, confirm the order should still ship before you make a label. Commerce stops sending that Processing order to Ship but doesn't withdraw a copy Ship already has.

1. Open **Store > Shipments**. Counts at the top show how many are **To ship**, need you to **Fix address**, and are **On the way**. Each row shows the order number (press it to open the order), who it goes to and a status: yellow **Needs label**; red **Fix address**, **Label cancelled**, **Purchase unconfirmed**, **Cancellation unconfirmed** or **Delivery problem**; blue **Label bought**, **In transit** or **Out for delivery**; green **Delivered**; white **Completed**.
2. The order page shows **Ship to** beside **Package**, then the items with their options and weights. A very large order shows its first 50 items.
3. Under **Buy a label**, check the box and the package weight in ounces (items plus box), then press **See prices**. Ground Advantage is selected when it has a price, otherwise the first service that does. **Edit package** goes back with your box and weight kept. If no service has a price, there is no **Buy label**.
4. Press **Buy label**. The page buys nothing without this press.
5. Press **Print label**. The PDF opens in a new tab through a link that works for five minutes and only for that label. Open the order again for a fresh link.

If any item has no weight in Commerce, its weight shows as **Not set** and Ship asks you to weigh the whole package.

If the order, your ship-from address or the box changes after Ship showed prices, Ship discards them and asks you to get new ones.

Ship makes labels for the 50 states and DC only. U.S. territories and military APO, FPO and DPO addresses need customs forms, which Ship does not make yet, so those orders show **Fix address**. Ship goes by the ZIP code as well as the state.

### Which shipments get a label

| Shipment | Label |
| --- | --- |
| TEST order or manual shipment | A Pitney Bowes sandbox label: sandbox prices, a PDF and a tracking number, with nothing charged. Or a **Practice label**, which Ship makes itself without asking Pitney Bowes, so it works before you have keys. Its PDF says TEST - NOT POSTAGE. |
| Real order | None yet. A sandbox label cannot be mailed, and its tracking number would mark the order Completed in Commerce. Ship the order another way and complete it in Commerce. |

## When Pitney Bowes gives no clear answer

**Purchase unconfirmed** means Ship asked for a label and got no usable answer, so it may have been bought. Ship buys nothing else for that order. Press **Check last label**: if Pitney Bowes sold it, Ship records that label. Ship also checks by itself during the first 24 hours, if your store hands orders to it.

If Pitney Bowes has no record, tick **Buy a new label** and press **Buy label** to buy one replacement. That confirmation is good only for the order, address and boxes you were just shown. After 24 hours Pitney Bowes can no longer say whether the label was bought, so look for it in your Pitney Bowes transactions before you tick the box.

**Cancellation unconfirmed** means Pitney Bowes may have voided the label. Do not mail with it. Ship stops printing it, makes no replacement and holds its tracking number back from Commerce. Press **Check cancellation**. If Pitney Bowes confirms, or says it was already cancelled, the label is cancelled. If the time to void it has passed and Pitney Bowes says the label is still valid, it can be used again. Any other answer leaves it unconfirmed.

A purchase or cancellation can only be checked with the Pitney Bowes account that made it. If you changed accounts, save the earlier one's keys again.

## Cancel a label

**Cancel label** voids the label with Pitney Bowes. It does not cancel or refund the Commerce order. Once USPS shows the package in transit, out for delivery or delivered, Ship refuses to cancel and keeps tracking it.

If you cancel before the store picks the label up, Commerce never gets that tracking number. If the store already picked it up, Commerce can still mark the order **Completed** with the old number.

**Before buying a replacement**, check **Orders** in Commerce again. Buying another label won't replace the tracking number on a Completed order. If Commerce shows the cancelled number and the parcel hasn't shipped, choose **Move back to Processing** in Orders and reopen the order in Shipments once the store has passed the change to Ship. Once the replacement label with a new tracking number is purchased, a store running Commerce and Store emails with `order.tracking_updated` support sends an updated tracking email automatically when **Send shipping confirmations** is on (up to 3 updates per order). On earlier versions, send the shopper the corrected tracking number yourself.

## Print again

Ship keeps a copy of the PDF the first time you print, so later prints ask nobody. If you first print after Pitney Bowes's own link has expired, 24 hours after the purchase, Ship asks Pitney Bowes to reprint the same shipment. Pitney Bowes allows three reprints. None of this buys another label.

A cancelled label, or one whose cancellation is unconfirmed, does not print, even from a link made earlier.

## Tracking and label history

**Check tracking** asks Pitney Bowes where the parcel is now. A store that hands orders to Ship also has each label checked about every 6 hours, until it is delivered or for 45 days. Sandbox labels usually have no scans.

**Label history** lists every label, newest first and 50 at a time: when it was bought, the order, the service and price, the tracking number, and where it is or that it was cancelled. Press an order number to open it, then **Back to Label history** to return to the same page.

## Optional MCP tools

Enable Ship's tools in EmDash only for clients you trust with delivery addresses. An Editor or Administrator can use `ship_shipments_list` and `ship_shipment_show` for saved shipment and tracking status, and `ship_quote_rates` for TEST package prices. Those reads omit shopper details, tracking numbers and print links. If rates are unavailable, Ship distinguishes a real order (`LIVE_POSTAGE`) from a missing return address (`NO_SHIP_FROM`) or a missing Pitney Bowes connection (`NOT_CONNECTED`). For the latter two, ask an Administrator to finish **Shipping settings**.

`ship_prepare_label_preview` shows the **recipient's name and full address** alongside the package, USPS service and sandbox price for human review. It neither saves an approval nor buys a label.

`ship_buy_label` is disabled without an independent signer. An Administrator must provision the signer's **public** verification key in Ship's plugin settings and obtain a separate human signature for each exact proposal. Never give the private key to Ship or an MCP client. Check payment as above before approving. Approval lasts at most five minutes. If the order or quote changes, review a fresh preview. For an uncertain answer, check the shipment rather than approving a second purchase. See the [signer and retry contract](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/contracts/ship-mcp.md).

## Integration boundary

The store's own code carries orders and labels between Commerce and Ship through the plugin's private `sync` route. Checkout never waits for Ship.

| Call to `sync` | What happens |
| --- | --- |
| `{ orders }` | Ship keeps up to 8 order versions. The answer is `{ status, taken, labels, done }`: the versions Commerce need not offer again, and up to 8 bought labels, each with the exact order version it was bought for. |
| `{ done }` | Up to 8 label event ids Commerce has settled are acknowledged. |
| `{ poll: true }` | Bought labels are read with no order to send, and Ship asks Pitney Bowes about labels that are due. |

The route is POST only and refuses every signed-in person, an Administrator included. Repeats, late calls and calls out of order change nothing twice. `status` is `ok`, or `unavailable` with whatever did go through. Commerce completes an order only when the label is for its exact current version. Ship keeps the delivery address and item names, quantities, weights and options, and never the shopper's email, prices or payment details. The [handoff contract](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/contracts/ship-sync-v1.md) has the full rules.

The plugin's one public route, `label`, serves a single label's PDF to whoever holds its signed five-minute link.

## Sources and review scope

This article lives in the Ship repository, is reviewed with the code it describes, and was published from the `v{{version}}` tag. The plugin is tested against a stand-in for Pitney Bowes inside EmDash's own sandbox; those tests use no real Pitney Bowes account.

- [Release notes](https://github.com/dinkuskit/ship/releases/tag/v{{version}}) and [changelog](https://github.com/dinkuskit/ship/blob/v{{version}}/CHANGELOG.md)
- [Repository overview](https://github.com/dinkuskit/ship/blob/v{{version}}/README.md) and [plugin manifest](https://github.com/dinkuskit/ship/blob/v{{version}}/emdash-plugin.jsonc)
- [How a label gets bought](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/guide.md#how-a-label-gets-bought-from-the-store-admin)
- [The order handoff](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/contracts/ship-sync-v1.md)
