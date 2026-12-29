# DinkusKit Ship

Compare USPS rates and print a label for a paid
[Commerce](https://github.com/dinkuskit/commerce) order in EmDash.
The Ship plugin adds **Shipments** and **Shipping settings** to your store.
The Ship service keeps your labels and handles requests to Pitney Bowes.

**Hosted Ship currently runs in the Pitney Bowes sandbox.** No real postage
is charged. Sandbox and practice labels cannot be used to mail parcels.

## Connect your store

1. Install **DinkusKit Ship** (`dinkus-ship`) from the EmDash Registry.
   Open your store at its HTTPS address.
2. As an Administrator, open **Store → Shipments** and select **Connect**.
   The business owner approves at DinkusKit.com. If the store is already
   connected, choose **Finish setup** when offered.
3. In **Store → Shipping settings**, check the ship-from address and box sizes.

You can connect Ship independently. To see orders, your store’s server
must [send paid Commerce orders to Ship](https://github.com/dinkuskit/ship/blob/main/docs/contracts/ship-sync-v1.md).
Other order sources aren’t supported yet. Inventory is optional.

## Try a test label

On a store with the sandbox configured, an Editor or Administrator can
open a paid **TEST** order in **Shipments**.

1. Check the destination, box and total weight in ounces, including packaging.
2. Select **See prices** and choose a USPS service. Reviewing rates costs
   nothing and creates no label.
3. Select **Buy label** to confirm the sandbox label. **Print label** opens
   the PDF in a new tab.
4. With the order handoff configured, check Commerce after a few minutes
   for the tracking number and **Completed** status.

The shipping charge at checkout stays the same. If the result is unclear,
[check the existing label](https://dinkuskit.com/docs/reference/ship)
before trying again.

## For developers

Use `npm install @dinkuskit/ship` to register the plugin in code. The service
runs separately. The release workflow publishes to the EmDash Registry
first, then mirrors that version to npm in a separate step. Check the
version you installed before following a guide.

Repository guides follow `main`. Select the matching `vX.Y.Z` tag on GitHub
for instructions from your release.

[Hosted service](https://github.com/dinkuskit/ship/blob/main/service/README.md) · [Self-hosting](https://github.com/dinkuskit/ship/blob/main/docs/self-hosting.md) ·
[Integration and local checks](https://github.com/dinkuskit/ship/blob/main/docs/guide.md) · [Releases](https://github.com/dinkuskit/ship/blob/main/CHANGELOG.md)
