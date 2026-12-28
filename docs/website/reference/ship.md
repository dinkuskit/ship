---
article: reference/ship
title: "Ship"
summary: "Understand the Ship plugin, the hosted shipping service, and sandbox labels."
audience: "Store owners and developers"
product: "Ship"
version_scope: "Ship {{version}}"
---

Ship buys USPS shipping labels for Commerce orders. [Commerce](/docs/reference/commerce) owns checkout shipping charges and order records; Ship handles labels and reports tracking back. Ship does not own product stock or payment confirmation.

Shipping is outside the required first-test-order outcome. Start with [requirements](/docs/start-here) and [store setup](/docs/store-owners/setup); a test label cannot establish that checkout was paid or that Commerce saved the order.

This reference describes the Ship plugin `{{version}}`, released on the EmDash Registry as `dinkus-ship` on {{release_date}} (tag `v{{version}}`), and the hosted Ship service at ship.dinkuskit.com.

## The plugin and the hosted service

Ship has two parts that work together:

| Part | What it does |
| --- | --- |
| Ship plugin (`dinkus-ship`) | Adds two pages to the **Store** folder of the store admin. **Shipments**, for Editors and Administrators, lists the paid orders the store handed to Ship, newest first and 50 at a time with **Load more**, shows USPS prices, has **Buy label**, **Print label** and **Cancel label**, and has **Label history**. **Shipping settings**, for Administrators, holds the ship-from address, the Pitney Bowes postage account, the shipping email's reply-to address and box sizes. |
| Hosted Ship service | Takes the store's orders, buys, keeps and cancels labels, keeps the settings, and serves the owner's own pages at ship.dinkuskit.com (sign in with DinkusKit.com), which show the same settings, Pitney Bowes account and label history. |

The plugin keeps no label data and no settings. Every click reads from, saves to, or buys through the hosted service, so the plugin's pages and Ship's own pages always agree. Ship's own pages are the full path, and the fallback when the plugin is not installed.

A developer who builds and deploys the store can run the Ship service on their own Cloudflare account instead, by mounting the same plugin from npm in the store's code. The [self-hosting steps](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/self-hosting.md) cover it. A Ship installed from the Registry always uses ship.dinkuskit.com, and a self-hosted Ship has only the store admin's pages, not Ship's own.

## Set up the plugin

Install **DinkusKit Ship** from the plugin Registry. No other plugin has to connect first: Ship connects to DinkusKit.com on its own. An Administrator opens **Store > Shipments** in the store admin and presses **Connect**, and the business owner presses **Approve** at DinkusKit.com. Nothing is pasted: DinkusKit.com gives Ship its own store key, which the plugin keeps, with the Store ID, in its encrypted DinkusKit connection setting. Connect needs the store on its https web address with Ship installed from the Registry. Connecting also turns Ship on for the store; there is no separate switch at DinkusKit.com.

If the store is already connected to DinkusKit, for example through another DinkusKit plugin, the Shipments page says "Almost ready: this store is already connected to DinkusKit" and shows one **Finish setup** button instead. An Administrator presses it: there is no second approval, Ship gets its own store key, Ship turns on, and the page opens the orders. DinkusKit.com emails the business owner that Dinkus Ship joined the store. If the owner pressed Disconnect for Ship under Your stores, the page asks for the owner's Approve again instead. The orders page says which business the store is connected to and which DinkusKit plugins share it. Uninstalling Ship cancels only Ship's own key at DinkusKit.com.

If **Finish setup** says Ship could not confirm the attempt, press **Check setup**. If the attempt ended without a usable reply and the store is still eligible, **Finish setup** starts a fresh attempt without asking the owner to approve. If Ship is still waiting, you can press **Cancel setup** to end the attempt and see the setup option now available.

The plugin never sends the store key to Ship or to a store page. It trades the key at DinkusKit.com for a pass that lasts five minutes and reuses that pass for clicks in the next minute. A Disconnect at DinkusKit.com, which also turns Ship off, stops the Shipments page within a minute. A store connected before Ship turned on at Connect presses **Connect again** once. If DinkusKit.com no longer knows the key, the page shows **Connect again**.

A store upgraded from `0.2.1` does not use its old pasted key. The Shipments page asks for Connect once, and Connect removes the old Store ID and store key settings.

## Shipping settings

An Administrator opens **Store > Shipping settings**. Editors see a note to ask an Administrator. Each part saves to Ship straight away. If Ship rejects a save, look below the form you submitted for the reason:

- **Ship from**: the return address printed on every label.
- **Pitney Bowes postage**: real orders' labels are paid from your own Pitney Bowes postage account, and Pitney Bowes charges the card you add there, not DinkusKit. Press **Create your Pitney Bowes account** to sign up on Pitney Bowes' site with your ship-from address and email filled in, then come back and enter that account's username and password and press **Connect Pitney Bowes**. Ship sends them to Pitney Bowes once to find your account and keeps neither. Once connected, the page names the account and has **Disconnect Pitney Bowes**. If another tab connects or disconnects postage while Ship is checking your login, Ship discards your pending check, even if postage was already disconnected. Review the current settings before connecting again. TEST orders do not need an account.
- **Shipping email**: the Store emails plugin tells the shopper when an order completes, so Ship sends no email for the orders this version hands over. Ship itself emails only on stores whose older Commerce still sends orders to Ship directly, from orders@dinkuskit.com under your store's Site title; this reply-to address is for that email.
- **Box sizes**: each box's name, size in inches and empty weight in ounces, with **Remove** and **Add box size**. Labels need at least one.

Labels need the ship-from address and a box size; the Shipments page says so until both are set. Ship's own Settings page at ship.dinkuskit.com shows and changes the same settings.

## Label history

On **Store > Shipments**, **Label history** lists every label the store bought, newest first and 50 at a time with **Load more**: the day it was bought, the order, the service and postage, the tracking number and where the parcel is, or that the label was cancelled. Press an order number to open it, then use **Back to Label history** to return to the page you were viewing.

## Buy a label

**Check payment first.** In Commerce, open **Orders** and press **Inspect #N** for the same order number. If the payment shows **Voided**, **Refunded**, **Disputed** or **Dispute lost**, confirm the order should still ship before you make a label. Commerce stops sending that Processing order to Ship but doesn't withdraw a copy Ship already has. Ship can still show **Needs label**, and a label for that same order version can mark the order **Completed** in Commerce.

1. Open **Store > Shipments** in the store admin. Counts at the top show how many orders are **To ship**, need you to **Fix address**, and are **On the way**. Each row shows the order number (press it to open the order), who it goes to (name and city) and a status with a coloured dot: yellow **Needs label**; red **Fix address**, **Label cancelled**, **Cancellation unconfirmed** or **Delivery problem**; blue **Label bought**, **In transit** or **Out for delivery**; green **Delivered**; white **Completed** (finished in Commerce without a Ship label).
2. The order page shows **Ship to** on its address lines beside **Package** (the item count and what the items weigh), then the items with their weights. When any item has options, an **Options** column shows the shopper's choices, such as Size: M, so two sizes of one product show apart (Ship's own order page shows them in grey under the name). Weights read in pounds and ounces, such as 1 lb 4.5 oz. A very large order shows its first 50 items and its 50 newest labels, then says how many more there are; **Open in Ship** lists them all.
3. Under **Buy a label**, check the box and the package weight in ounces (items plus box), then press **See prices**. The review shows the quoted package and available USPS services with prices. Ground Advantage is selected when quoted; otherwise the first quoted service is selected. To change the package, press **Edit package**. The editor keeps the quoted box and weight so you can make your change and get a new quote. If no service has a price, the editor stays open and there is no **Buy label** action.
4. Press **Buy label**. Nothing is bought without this press.
5. Press **Print label**. The PDF opens in a new tab through a link that works for five minutes and only for that label.

Once a label is bought, the order page shows the **Label** beside Ship to (service, tracking number, box and weight, and where the parcel is), then the date and price with **Print label** beside them, and **Track on USPS** and **Cancel label** below. The **Labels** table lists every label Ship made for the order, cancelled ones included. For live parcels, the daily tracking check can recover a missed **Delivered** update and uses the carrier's time zone to put it in order with earlier scans.

**Completed the order by hand?** If you entered different tracking or left it blank, Ship may not be able to match a label to the shipment. Open the order from **Shipments** or **Label history**. If there's just one outstanding label and USPS hasn't shown it in transit, out for delivery or delivered, you can still use **Cancel label** without reopening the order. Check the tracking number in the confirmation and cancel only an unused label. This does not change the tracking number the shopper sees.

Within a few minutes the store hands the label to Commerce, which marks the order Completed with USPS and the tracking number, the same as when the label is bought on Ship's own page. Commerce completes only the exact order version the label was bought for: if the address was corrected after the purchase, the order stays as it is until you cancel that label and buy a new one.

If Ship cancels the label before the store picks it up, Commerce never gets that tracking number. If the store already picked it up, Commerce can still mark the order **Completed** with the old tracking number. Pressing **Cancel label** twice, or in two tabs at once, cancels the label once. **Cancel label** cancels the label only; it does not cancel or refund the Commerce order. Once USPS shows the package in transit, out for delivery or delivered, Ship refuses to cancel its label, asks Pitney Bowes nothing, and keeps tracking the package. Payment refunds belong to the payment and order workflow.

**Cancellation unconfirmed** means Pitney Bowes may have voided the label. Do not mail with it. Ship blocks printing and replacement and holds the tracking number back from further pickups. Press **Check cancellation** on the order in Shipments or on Ship's own page. If Pitney Bowes confirms the cancellation or says the label was already cancelled, Ship marks it cancelled. If the time to void it has passed and Pitney Bowes confirms the label is still valid, Ship makes it available again. Any other answer, including an unauthorized or forbidden request, leaves the cancellation unconfirmed.

**Before buying a replacement**, check **Orders** in Commerce again. Ship can still offer a label before it learns the order is **Completed**. Buying another label won't replace the tracking number on a Completed order. If Commerce shows the cancelled tracking number and the parcel hasn't shipped, wait for Ship to show **Completed in Commerce**, then choose **Move back to Processing** in Orders. Reopen the order in Shipments once the store has passed the change to Ship. Once the replacement label with a new tracking number is purchased, a store running Commerce and Store emails with `order.tracking_updated` support sends an updated tracking email automatically when **Send shipping confirmations** is on (up to 3 updates per order). It stays silent if tracking is unchanged, and if the initial shipping confirmation has not sent yet it updates that email instead of sending a second one. On stores running an earlier Store emails version (such as `0.2.3`) or Commerce without `order.tracking_updated`, Store emails still updates only a waiting confirmation and won't send a second email after handoff—if the shopper already received the original confirmation, send them the corrected tracking number directly.

Ship makes labels for the 50 states and DC only. An address in a US territory (Puerto Rico, the US Virgin Islands, Guam and the other islands) or a military APO, FPO or DPO address needs customs forms, which Ship does not make yet, so the order shows **Fix address**. Ship goes by the ZIP code as well as the state, so a territory or military ZIP code typed with a state's name is caught too. Hawaii and Alaska are states and get labels.

If the order changes in Commerce while Ship is getting prices, Ship discards the old rates. Check the updated address and package, then press **See prices** again if the order still needs a label.

If any item has no weight in Commerce, the plugin shows its weight as **Not set** and warns you to weigh the whole package. The prefilled package weight includes only known item weights and the empty box; update it before checking prices or buying a label. If the plugin rejects the weight, correct it in the same form; it keeps the selected box and label kind. For a sandbox or live label, check prices again using the corrected weight before buying.

On Ship's own order page, **Labels** keeps the full tracking number, package, postage and **Open PDF to print** / **Cancel label** actions together. On phones each label's fields stack rather than pushing its actions offscreen. Printing reopens the label already bought; it does not buy another one.

If a label purchase's answer is lost, **Check last label** on Ship's own order page looks for the original without buying postage. If Pitney Bowes has no record, **Buy a new label** confirms only the attempt and order details Ship just checked. To see prices or switch to practice, go back to the label options first. Ship also looks for the original by itself during the first 24 hours, and records the label if Pitney Bowes sold it.

Pitney Bowes can only say for 24 hours whether a label was bought. After that, a missing label may still have been bought and paid for, so Ship says it cannot tell. Look for the label in your Pitney Bowes transactions. If it is not there, tick **I checked my Pitney Bowes transactions and the last label was not bought. Buy a new label** on Ship's own order page, then buy. Ship keeps the old purchase's transaction id. The plugin's Shipping page (including self-hosted stores) shows the same warning and lets you tick **Buy a new label** after checking your Pitney Bowes transactions, then press **Buy label** to buy one replacement with the service you chose.

If someone already retried, a check is still in progress, or the order or postage account changed, reopen the order and review the current details rather than reusing the old confirmation.

Ship keeps its own copy of each label's PDF. If Pitney Bowes cannot hand the PDF over when the label is bought, Ship keeps trying Pitney Bowes's original link for that label in the background while the link lasts (24 hours), so the label is printable later even if nobody opened Print in time. A label Pitney Bowes sold is recorded with its tracking number and price even when its PDF link is missing or at an address Ship does not open. If that original link expires before Ship saved a copy, pressing **Print label** asks Pitney Bowes to reprint the existing shipment (up to Pitney Bowes's three-reprint limit), keeps any returned download link for retries until it is saved, and caches the PDF so later prints come straight from Ship. Neither background retries nor reprints ever buy another label. If Pitney Bowes can no longer reprint the label, Print tells you to check the order status instead of asking you to retry. Ship cannot buy a replacement for a completed order. Only consider cancelling the label if the order is still processing and the parcel has not been mailed.

## Sandbox and practice labels

Ship runs on the Pitney Bowes sandbox. Live postage is not available yet. A sandbox PDF and tracking number are not postage for mailing a parcel.

| TEST-order label | Behavior |
| --- | --- |
| Pitney Bowes sandbox label | Available when the sandbox configuration is complete. Uses sandbox rates, shipment creation, PDF, and tracking; it charges no real postage. The page marks it TEST SANDBOX. If the sandbox goes offline after you open the form on Ship's own page, reopen the form to choose practice; Ship will not substitute it. |
| Practice label | Made without calling Pitney Bowes when the owner presses **Make practice label** or **Make practice label instead** on a TEST order. That choice stays practice if the sandbox becomes available before the form is submitted. The PDF says TEST - NOT POSTAGE and PRACTICE LABEL - DO NOT MAIL. |

A TEST order stays TEST everywhere and never gets live postage. A real order needs the owner's own Pitney Bowes postage account connected in **Shipping settings** (or Ship's own Settings page); until one is connected, prices and labels for real orders are refused.

Tracking updates (In transit, Out for delivery, Delivered, Problem) come from Pitney Bowes for live labels only, so they do not appear while Ship is on the sandbox.

## Integration boundary

The store's own code carries orders and labels between Commerce and Ship, once a minute, through the Ship plugin's private `sync` route. Checkout never calls ship.dinkuskit.com, so sales go on while Ship is down and labels wait. (On a store with an older Commerce, Commerce itself still calls the three hosted routes below.)

| Call to `sync` | What happens |
| --- | --- |
| `{ orders }` | Up to 8 order versions go to Ship. The answer is `{ status, taken, labels, done }`: the versions Commerce need not offer again, and up to 8 bought labels, each with the exact order version it was bought for. |
| `{ done }` | Up to 8 label event ids Commerce has settled are acknowledged. |
| `{ poll: true }` | Bought labels are read with no order to send. Without orders, `done` or `poll`, Ship is not called. |

The route is POST only and refuses every signed-in person, an Administrator included. Repeats, late calls and calls out of order change nothing twice. A store that has not connected Ship gets `status: "not_connected"`, and an outage gets `status: "unavailable"` with whatever did go through. The [handoff contract](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/contracts/ship-sync-v1.md) has the full rules.

The plugin calls three routes on the hosted service for this, with a DinkusKit store pass scoped `ship:orders` that it trades its own store key for:

| Route | Purpose |
| --- | --- |
| `POST /v1/orders` | Accept a versioned Commerce shipping record. |
| `GET /v1/labels?limit=8` | Read label events awaiting acknowledgement. |
| `POST /v1/labels/ack` | Acknowledge a delivered label event. |

The plugin's Shipments and Shipping settings pages call routes under `/v1/admin/` with a pass scoped `ship:admin`. The store always comes from the signed pass, never from anything in the request. Ship accepts the current or a newer order version and never overwrites it with an older one. It keeps the US delivery address and line quantities; the shopper's email, billing details and payment credentials stay out of the handoff. None of these is a public, unauthenticated API.

## Sources and review scope

This article lives in the Ship repository, is reviewed with the code it describes without signing in, buying labels or buying postage, and was published from the `v{{version}}` tag:

- [Release notes](https://github.com/dinkuskit/ship/releases/tag/v{{version}}) and [changelog](https://github.com/dinkuskit/ship/blob/v{{version}}/CHANGELOG.md)
- [Repository overview](https://github.com/dinkuskit/ship/blob/v{{version}}/README.md) and [plugin manifest](https://github.com/dinkuskit/ship/blob/v{{version}}/emdash-plugin.jsonc)
- [What the Ship plugin calls](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/contracts/ship-plugin-v1.md)
- [The order handoff](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/contracts/ship-sync-v1.md)
- [Run Ship on your own Cloudflare account](https://github.com/dinkuskit/ship/blob/v{{version}}/docs/self-hosting.md)
- [Hosted service contract](https://github.com/dinkuskit/ship/blob/v{{version}}/service/README.md)
