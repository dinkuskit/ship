# DinkusKit Ship

Compare USPS rates and buy, print, track and cancel a label in EmDash, with
your own Pitney Bowes account. The Ship plugin adds **Shipments** and
**Shipping settings** to your store. Your keys, orders and labels stay in your
store, and it contacts only Pitney Bowes.

**Ship uses the Pitney Bowes sandbox.** No real postage is charged. Sandbox
and practice labels cannot be used to mail parcels.

## Set up

1. Install **DinkusKit Ship** (`dinkus-ship`) from the EmDash Registry.
2. As an Administrator, open **Store → Shipping settings**. Enter the API key,
   API secret and Shipper ID of your Pitney Bowes sandbox account. Ship checks
   them with Pitney Bowes before it saves them, encrypted.
3. Save your U.S. ship-from address, and a box size if you ship Commerce orders.

Updating from 0.5.0 or older? Those versions kept labels at hosted Ship. See
[what to do before you update](docs/website/reference/ship.md#if-you-used-hosted-ship-before).

## Try a test label

An Editor or Administrator opens **Store → Shipments**.

1. Select **Create manual shipment** and enter a U.S. address and the packed
   size and weight, or open a **TEST** order from Commerce.
2. Select **See prices** and choose a USPS service. Nothing is bought yet.
3. Select **Buy label**. **Print label** opens the PDF in a new tab.
4. **Cancel label** voids it again.

If a purchase or cancellation gets no clear answer, Ship says so and offers
**Check last label** or **Check cancellation**. It never buys a second label
without asking.

## With Commerce

[Commerce](https://github.com/dinkuskit/commerce) is optional. Your store’s
server [hands its paid orders to Ship](https://github.com/dinkuskit/ship/blob/main/docs/contracts/ship-sync-v1.md)
and the tracking numbers back. Real orders get no label until live postage is
available. The shipping charge at checkout stays the same. Inventory is optional.

## For developers

Use `npm install @dinkuskit/ship` to register the plugin in code. The release
workflow publishes to the EmDash Registry first, then mirrors that version to
npm in a separate step. Check the version you installed before following a guide.

Repository guides follow `main`. Select the matching `vX.Y.Z` tag on GitHub
for instructions from your release. `service/` is the hosted service that
stores on 0.5.0 and older still use.

[Integration and local checks](https://github.com/dinkuskit/ship/blob/main/docs/guide.md) · [Hosted service](https://github.com/dinkuskit/ship/blob/main/service/README.md) · [Releases](https://github.com/dinkuskit/ship/blob/main/CHANGELOG.md)
