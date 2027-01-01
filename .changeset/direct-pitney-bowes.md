---
"@dinkuskit/ship": minor
---

Ship now works with your own Pitney Bowes sandbox keys and contacts nobody else. Paste the API key, API secret and Shipper ID in **Shipping settings**; your orders, labels and settings stay in your store's database. There is no Connect, no DinkusKit.com account and no separate Ship service.

- **Create manual shipment** prices, buys, prints, tracks and cancels a sandbox label without Commerce.
- Box sizes can be edited, and **Check last label** and **Check tracking** are on the order page.
- Real (non-TEST) orders get no sandbox label, because it could not be mailed. Live postage is not available yet.

**Before you update from 0.5.0 or older:** orders, labels, box sizes and the ship-from address at hosted Ship are not moved. Buy, print and cancel what you still need there, wait until Commerce shows those orders Completed, then update and enter your settings again. The old connection setting is left alone and unused. The `serviceOrigin` setting for a self-hosted Ship is no longer read.
