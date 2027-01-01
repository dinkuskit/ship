1. Use an EmDash site with Registry sandbox support.
2. Install DinkusKit Ship. It asks to contact two hosts: `shipping-api-sandbox.pitneybowes.com` and `stg-labels-cls.gcs.pitneybowes.com`.
3. As an Administrator, open **Store > Shipping settings**. Enter the API key, API secret and Shipper ID of your Pitney Bowes sandbox account, then your U.S. ship-from address. Add a box size if you will ship Commerce orders.
4. Open **Store > Shipments**, choose **Create manual shipment**, and press **See prices**, **Buy label** and **Print label**.

Never mail a parcel with a sandbox or practice label. Live postage is not available yet.

**Updating from 0.5.0 or older?** Those versions kept orders and labels at hosted Ship, and nothing is moved. Read [what to do before you update](https://dinkuskit.com/docs/reference/ship#if-you-used-hosted-ship-before) first.

[DinkusKit Commerce](https://plugins.emdashcms.com/plugins/@dinkuskit.com/dinkus-commerce) is optional. Its paid orders reach Ship through your store's own code.
