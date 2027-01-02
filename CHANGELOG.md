# @dinkuskit/ship

## 0.6.0

### Minor Changes

- [#156](https://github.com/dinkuskit/ship/pull/156) [`efe3a47`](https://github.com/dinkuskit/ship/commit/efe3a47883d672dd8804aae9d409bd6ccde302cd) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Ship now works with your own Pitney Bowes sandbox keys and contacts nobody else. Paste the API key, API secret and Shipper ID in **Shipping settings**; your orders, labels and settings stay in your store's database. There is no Connect, no DinkusKit.com account and no separate Ship service.
  
  - **Create manual shipment** prices, buys, prints, tracks and cancels a sandbox label without Commerce.
  - Box sizes can be edited, and **Check last label** and **Check tracking** are on the order page.
  - Real (non-TEST) orders get no sandbox label, because it could not be mailed. Live postage is not available yet.
  
  **Before you update from 0.5.0 or older:** orders, labels, box sizes and the ship-from address at hosted Ship are not moved. Buy, print and cancel what you still need there, wait until Commerce shows those orders Completed, then update and enter your settings again. The old connection setting is left alone and unused. The `serviceOrigin` setting for a self-hosted Ship is no longer read.

- [#157](https://github.com/dinkuskit/ship/pull/157) [`527dd9e`](https://github.com/dinkuskit/ship/commit/527dd9e620bd192f1d950d3bf19dc2cef8069ddb) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add optional MCP shipment status, USPS sandbox rates and label previews. Buying through MCP requires an Administrator and a separate signed human approval for the reviewed shipment and price.

### Patch Changes

- [#148](https://github.com/dinkuskit/ship/pull/148) [`7e0155f`](https://github.com/dinkuskit/ship/commit/7e0155f6f3b6a375f431b58f11c3ed043166027e) Thanks [@saarius](https://github.com/saarius)! - If the order changes while you're checking USPS prices, Ship keeps your package details and asks you to check prices again instead of showing rates for the previous address.

- [#152](https://github.com/dinkuskit/ship/pull/152) [`72ad8f9`](https://github.com/dinkuskit/ship/commit/72ad8f992b95bd43c0877a4b6d2191fb767f7e1e) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Fail closed when `SHIP_STORE_IDS` is unset or empty, requiring explicit `SHIP_STORE_IDS="*"` opt-in for hosted multi-tenant mode or an explicit store ID list.

- [#155](https://github.com/dinkuskit/ship/pull/155) [`26343dd`](https://github.com/dinkuskit/ship/commit/26343ddab7bb5b782c896ab416ff633564e66df5) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Enforce composite `(tracking, site, label_id)` ownership with conflict quarantine in `TrackingIndex`, make `StoreShipping` purchase/cancel `tracking_work` staging atomic and `tracking_rev`-fenced, fence `recordDelivery`, and admit tracking webhooks through a durable inbox with pre-dispatch re-verification.

- [#146](https://github.com/dinkuskit/ship/pull/146) [`d1fad99`](https://github.com/dinkuskit/ship/commit/d1fad990ed408703e90c415525251308408eaa9c) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Expose TypeScript declarations for `@dinkuskit/ship/sandbox` and document Registry and npm installation.

## 0.5.0

### Minor Changes

- [#136](https://github.com/dinkuskit/ship/pull/136) [`86f2497`](https://github.com/dinkuskit/ship/commit/86f2497fd74fbe049f02ef6d5a51d4f692784db9) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Ship connects to DinkusKit.com on its own, with no other plugin connected first, and has a private `sync` route that lets the store's own code hand paid orders to Ship and bought labels back to Commerce with Ship's own store key. Repeated, late and out-of-order handoffs change nothing twice, and Ship being down never stops a sale. The Store emails plugin sends the one shipping email: Ship no longer gets the shopper's email address through the handoff.

- [#139](https://github.com/dinkuskit/ship/pull/139) [`886820a`](https://github.com/dinkuskit/ship/commit/886820ac465ac689857533bdd666d9f078b860ad) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - A store that mounts Ship from npm in its own code can now use a Ship service on its own Cloudflare account, by declaring and saving a `serviceOrigin` setting. Registry installs are unchanged: they have no such setting and always use ship.dinkuskit.com. The steps are in docs/self-hosting.md.

### Patch Changes

- [#140](https://github.com/dinkuskit/ship/pull/140) [`afffa20`](https://github.com/dinkuskit/ship/commit/afffa20b9e25eb0d2fa6d323c604c0299bb27280) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Upgrade EmDash dependencies to 1.8.0.

- [#144](https://github.com/dinkuskit/ship/pull/144) [`6b9fa21`](https://github.com/dinkuskit/ship/commit/6b9fa2125668e633c545eadc064ab63a7ffe59d4) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Reduce the hosted service Worker bundle by 41% (342 KB to 202 KB raw, -26.9% gzip), trim the plugin sandbox bundle by 991 bytes, and speed up `GET /v1/admin/orders` p50 by 18.6% (p95 by 41.4%).

- [#142](https://github.com/dinkuskit/ship/pull/142) [`5e0bdc8`](https://github.com/dinkuskit/ship/commit/5e0bdc8b5fa7fb14f964bc4695c50a2e76d41800) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Three ways a store could pay for a second label are closed in hosted Ship, and the plugin keeps replacement recovery working for unverified purchases past 24 hours. A label USPS shows in transit, out for delivery or delivered can no longer be cancelled. A label Pitney Bowes sold is recorded from its shipment id, tracking number and price even when its PDF link is missing or on a host Ship does not open. Ship looks up a purchase whose answer was lost by itself while Pitney Bowes can still answer (24 hours); after that a missing label counts as unknown (`LAST_LABEL_UNVERIFIED`), and both Ship's order page and the plugin's Shipping page require explicit confirmation that the owner checked their Pitney Bowes transactions before buying again. Replaced transaction ids are kept. Existing stores gain three columns and one table, with no change to saved rows.

## 0.4.0

### Minor Changes

- [#101](https://github.com/dinkuskit/ship/pull/101) [`1582781`](https://github.com/dinkuskit/ship/commit/1582781770897bbb52ae99db95bd43749c3ad972) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - The Shipments page offers **Finish setup** when the store is already connected to DinkusKit: one press by an Administrator, no second approval at DinkusKit.com, and Ship turns on. The orders page says which business the store is connected to and which DinkusKit plugins share it, and uninstalling Ship cancels only its own DinkusKit key. A store whose Ship is off at DinkusKit.com is asked to press Connect again, which turns it on. Needs DinkusKit.com with the Finish setup routes; until then the page shows Connect as before.

- [#98](https://github.com/dinkuskit/ship/pull/98) [`22a564e`](https://github.com/dinkuskit/ship/commit/22a564ef731dfdf51328b2c597aee80900d4ac00) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Lay out the Shipments page like the Commerce order page: To ship, Fix address and On the way counts above a list whose order number opens the order; an order page with Ship to beside the package or label, an Items table with weights in pounds and ounces, USPS services listed with their prices, statuses marked with a coloured dot, and every label in one Labels table.

- [#102](https://github.com/dinkuskit/ship/pull/102) [`b526a66`](https://github.com/dinkuskit/ship/commit/b526a6662448659d93c16e6daecd8ae880f38798) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Add a Shipping settings page to the Store folder (Administrators only): the ship-from address, the Pitney Bowes postage account (sign-up link, connect with username and password, disconnect), the shipped email's reply-to address and box sizes, saved on hosted Ship. The Shipments page gains Label history, every label the store bought, 50 at a time. No new permission or host; until ship.dinkuskit.com has the new routes both link to Ship's own pages.

### Patch Changes

- [#113](https://github.com/dinkuskit/ship/pull/113) [`7fa9e65`](https://github.com/dinkuskit/ship/commit/7fa9e65095714153032f3547847a1da5b78334c3) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Hosted Ship: refuse labels for territory and military ZIP codes whatever state was typed, cancel a label only once when Cancel label is pressed twice, give the DinkusKit.com token check 10 seconds, keep one tracking update that cannot be recorded from failing the rest, and treat a status like "constructor" as unknown.

- [#120](https://github.com/dinkuskit/ship/pull/120) [`09aa00e`](https://github.com/dinkuskit/ship/commit/09aa00e20155065eb8511dd64086ebe233c87112) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - A label cancellation Pitney Bowes does not confirm — its answer lost after Ship asked — no longer leaves the label looking bought while Commerce completes the order with tracking that may already be voided. Ship holds the label as `cancel_pending`: `GET /v1/labels` keeps its unacknowledged event from Commerce, the Shipments page and Ship's own order page show **Cancellation unconfirmed** with **Check cancellation** and no Print or replacement label, and checking asks Pitney Bowes again — a confirmed or already-cancelled answer finishes the cancel, and only a refusal carrying authoritative evidence that the label is still active (the void window has passed) makes the label bought again so its tracking goes to Commerce as before. HTTP 401, HTTP 403 and generic refusals keep `cancel_pending` and its tracking held back. Confirmed cancels and definite refusals of a bought label behave exactly as before, and a label Commerce already picked up is never rewritten.

- [#100](https://github.com/dinkuskit/ship/pull/100) [`bcfb0ae`](https://github.com/dinkuskit/ship/commit/bcfb0aecac54fe34f53280c530e54b4f2d48efbc) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.5.0 (blocks 1.5.0, plugin CLI 0.13.6, plugin types 0.6.1). The runtime peer moves to exact `emdash` 1.5.0. The Ship plugin builds byte for byte the same (28,523 bytes), and the hosted Ship service does not change.

- [#112](https://github.com/dinkuskit/ship/pull/112) [`167b1e4`](https://github.com/dinkuskit/ship/commit/167b1e49956d6ed3aa6c748b7948aadffbb02f8e) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.6.0 (blocks 1.6.0, plugin CLI 0.13.7, plugin types 0.6.1). The runtime peer moves to exact `emdash` 1.6.0. The Ship plugin builds byte for byte the same (`dist/plugin.mjs` 43,930 bytes, SHA-256 `1ff87e06…`), so stores on EmDash 1.5 and 1.6 run the same Ship, and the hosted Ship service does not change.

- [#129](https://github.com/dinkuskit/ship/pull/129) [`a7e2a31`](https://github.com/dinkuskit/ship/commit/a7e2a31d4f2af0f79ef0ba72c8a89c92982731ec) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.7.1 (blocks 1.7.1, plugin CLI 0.13.9, plugin types 0.6.1). The runtime peer moves to exact `emdash` 1.7.1. The Ship plugin builds byte for byte the same (`dist/plugin.mjs` 51,534 bytes, SHA-256 `2a395f33…`), and the hosted Ship service does not change.

- [#123](https://github.com/dinkuskit/ship/pull/123) [`acc308b`](https://github.com/dinkuskit/ship/commit/acc308b1eff902383b78401dde4e84d283cd5679) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Preserve replacement refresh tokens across verifier outages and harden credential cache deadline, rejection, and 401 recovery handling.

- [#125](https://github.com/dinkuskit/ship/pull/125) [`d97d719`](https://github.com/dinkuskit/ship/commit/d97d7191e2eb90a8707f6cb3b18603e7f65520c6) Thanks [@saarius](https://github.com/saarius)! - Keep the box and weight when staff edit a quoted package in Shipments. Review the packed weight and quoted services before buying, or return to the package editor for a new quote.

- [#121](https://github.com/dinkuskit/ship/pull/121) [`bb133dc`](https://github.com/dinkuskit/ship/commit/bb133dc4fda05c955d1f4447c782a2a46d5e416b) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Hosted Ship: when a bought label's first PDF download from Pitney Bowes fails, keep trying the same original link in the background inside its 24-hour life, so the label stays printable after that link expires. A cancelled label is never retried, Pitney Bowes is never called after the link expires, and Print then says the link has expired and to check the order status before cancelling the label. Ship does not replace labels on completed orders.

- [#97](https://github.com/dinkuskit/ship/pull/97) [`e838486`](https://github.com/dinkuskit/ship/commit/e838486c90dd1559581385698076dacdee8fa8bd) Thanks [@saarius](https://github.com/saarius)! - Mark incomplete item weights and warn merchants to weigh the whole package on the native Shipping page.

- [#104](https://github.com/dinkuskit/ship/pull/104) [`fa11fd9`](https://github.com/dinkuskit/ship/commit/fa11fd9329cf67a4e15665ffd4fe7d320f6f7c29) Thanks [@saarius](https://github.com/saarius)! - Show a refused Shipping settings save beside the submitted form so the reason stays near the fields the merchant can correct.

- [#107](https://github.com/dinkuskit/ship/pull/107) [`c3cccd8`](https://github.com/dinkuskit/ship/commit/c3cccd86c59630d600fbd2726b12f2cdb7474d74) Thanks [@saarius](https://github.com/saarius)! - Keep the box, label kind and entered weight when the Shipments label form rejects a weight, so you can correct it without starting again.

- [`2030a3e`](https://github.com/dinkuskit/ship/commit/2030a3ece098d13f60e52c77931863f89c2426d3) Thanks [@saarius](https://github.com/saarius)! - Recheck the order and bind **Buy a new label** to the attempt Ship checked, so a delayed confirmation can't buy postage for a later attempt.

- [#103](https://github.com/dinkuskit/ship/pull/103) [`4fc7962`](https://github.com/dinkuskit/ship/commit/4fc796279a7fbe22fd800b5b2bc8cd5e7faafc71) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Retire unacknowledged `label_events` rows when a label is cancelled so Commerce never marks an order shipped with a voided tracking number, and enforce explicit `LABEL_STATE_TRANSITIONS` and `PURCHASE_STATE_TRANSITIONS` tables in the Ship service store.

- [#105](https://github.com/dinkuskit/ship/pull/105) [`a2ff9b2`](https://github.com/dinkuskit/ship/commit/a2ff9b271bcfe3c82334f9df415919f3923a2c36) Thanks [@saarius](https://github.com/saarius)! - Return from an order opened in Label history to the same page of labels, even after cancelling or checking prices for a replacement.

- [#98](https://github.com/dinkuskit/ship/pull/98) [`801c578`](https://github.com/dinkuskit/ship/commit/801c578f7200c5bd953d7d76c4c3fc44bc9740ba) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Show the options each shopper chose (such as "Size: M") in an Options column on the Shipments order page and in grey under the item name on Ship's own order page, so two sizes of one product no longer look identical when packing. Ship keeps the new optional `options` text on each order line from Commerce and drops an unusable one rather than refusing the order.

- [#109](https://github.com/dinkuskit/ship/pull/109) [`04c9213`](https://github.com/dinkuskit/ship/commit/04c921340753d914902cdc5a5ed6aecd69e2a7ae) Thanks [@saarius](https://github.com/saarius)! - Show that Ship setup is unconfirmed when DinkusKit.com’s reply is lost. If the attempt ended, offer Finish setup again when the store still qualifies, without asking the business owner to approve again.

- [#124](https://github.com/dinkuskit/ship/pull/124) [`12b1bdd`](https://github.com/dinkuskit/ship/commit/12b1bdd85a2bc169ab3f5af19e6e46d14e703fe0) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Offer only the USPS services Ship quoted a price for on the Shipments page, select Ground Advantage when quoted and otherwise the first quoted service, and keep a quote with no price on See prices with the box and weight editable to recheck instead of offering Buy label.

- [#99](https://github.com/dinkuskit/ship/pull/99) [`36c38b1`](https://github.com/dinkuskit/ship/commit/36c38b1ca13a780a33072c23d81699e95bbf7fe1) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Shipments moves from the Dinkus Ship sidebar folder to the shared **Store** folder, beside Commerce's Orders and Commerce settings and Payments' Payment settings. Only the folder label changes: no permissions, routes or page addresses change.

## 0.3.1

### Patch Changes

- [#81](https://github.com/dinkuskit/ship/pull/81) [`39f79a8`](https://github.com/dinkuskit/ship/commit/39f79a89024bc49725f91264a32e40a7b4010190) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Build and test against EmDash 1.4.0 (blocks 1.4.0, plugin CLI 0.13.5). The runtime peer moves to exact `emdash` 1.4.0. The Ship plugin's behaviour and the hosted Ship service do not change.

- [#87](https://github.com/dinkuskit/ship/pull/87) [`7179d67`](https://github.com/dinkuskit/ship/commit/7179d67a1185a10539db99c33bf00daa7a3dfbf7) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Publish the Registry icon and screenshots through the EmDash release-action
  from emdash-cms/emdash#4467, so a new release carries its listing artwork.

- [#84](https://github.com/dinkuskit/ship/pull/84) [`f3602ee`](https://github.com/dinkuskit/ship/commit/f3602ee8c82d3b0e2e20f0944645d74b15442ede) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Improve the DinkusKit Ship registry listing with branded artwork, website and documentation links, searchable keywords, and explicit sandbox-postage guidance.

- [#69](https://github.com/dinkuskit/ship/pull/69) [`c7f240e`](https://github.com/dinkuskit/ship/commit/c7f240e899a345aaf87a68461e6a91277a691eee) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Put the Ship admin page in a "Dinkus Ship" sidebar folder and name it "Shipments". The page path stays `/shipping`.

- [#88](https://github.com/dinkuskit/ship/pull/88) [`9744422`](https://github.com/dinkuskit/ship/commit/9744422d85fd9902fc01c9004cf17684a1f375cf) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Show the Shipping page's orders 50 at a time with Load more. A store with about 175 or more orders got
  "Plugin returned invalid Block Kit content" instead of the list, because EmDash refuses a page of more
  than 2,000 parts.

- [#86](https://github.com/dinkuskit/ship/pull/86) [`41a139c`](https://github.com/dinkuskit/ship/commit/41a139c1f99e2ca3662ef9ba4d22179ef151676b) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Centre the Registry icon on a transparent 256 × 256 square so the listing's
  square crop shows the whole Ship logo.

## 0.3.0

### Minor Changes

- [#65](https://github.com/dinkuskit/ship/pull/65) [`346f151`](https://github.com/dinkuskit/ship/commit/346f151aad5d7f587c66ea2475fbf8fa6db44caf) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Connect to DinkusKit replaces pasting the Store ID and store key: an Administrator presses Connect on the Shipping page, the business owner approves at DinkusKit.com, and Ship gets its own store key, kept encrypted. Commerce connects first. The Store ID and store key settings are gone; a key DinkusKit.com no longer knows shows Connect again. A store upgraded from 0.2.1 never uses its pasted key: the Shipping page says to Connect once, and Connect removes the old settings.

## 0.2.1

### Patch Changes

- [#62](https://github.com/dinkuskit/ship/pull/62) [`d433d5e`](https://github.com/dinkuskit/ship/commit/d433d5e8c43b65a3a65a1cde741e3b878455f3ae) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Ship 0.2.1 is the first release cut from a release/X.Y.Z branch. The plugin code is unchanged from 0.2.0; the release is how the new release path (GrillTrack release-branches-079) gets proven end to end.

## 0.2.0

### Minor Changes

- [#57](https://github.com/dinkuskit/ship/pull/57) [`5173fd6`](https://github.com/dinkuskit/ship/commit/5173fd627c33442b17d81bc18f4aeccc47e782ba) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - The Shipping page reuses its Ship pass for later clicks for up to a minute instead of trading the store key at DinkusKit.com on every click, so a burst of clicks shares one trade and a labelling session stays clear of the pass rate limit. The pass is kept in the plugin's own KV beside a fingerprint of the key it was traded with, so a newly pasted key takes effect at once, and a key replaced or a Ship turned off at DinkusKit.com stops clicks within a minute. A kept pass Ship no longer accepts is dropped and the call retried once on a fresh one.

## 0.1.0

### Minor Changes

- [#49](https://github.com/dinkuskit/ship/pull/49) [`45b42c7`](https://github.com/dinkuskit/ship/commit/45b42c7a0be8898028a9e9ad92320b4dd59a19d7) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Commerce's "Create shipping label" button lands on the store admin's Shipping page once the Ship plugin has called hosted Ship, opening that order; the plugin's "Open in Ship" links keep Ship's full page.

- [#49](https://github.com/dinkuskit/ship/pull/49) [`787552e`](https://github.com/dinkuskit/ship/commit/787552e67d9e26501d736385c3a9d4ea0ce02ea8) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Live labels show where they are: Pitney Bowes's tracking updates reach hosted Ship, a daily check asks about labels not yet delivered, and the Shipping page and Ship's own page read In transit, Out for delivery, Delivered or Problem.

- [#44](https://github.com/dinkuskit/ship/pull/44) [`e811875`](https://github.com/dinkuskit/ship/commit/e811875ada8d6a5029ff7b9dec3464ebfc9ef4df) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - The Ship plugin for the EmDash store admin: a Shipping page where Editors and
  Administrators see paid orders waiting for a label, see USPS prices, buy a
  label, print it in a new tab and cancel it, all through the hosted Ship
  service. The old sandbox test plugin is gone.

### Patch Changes

- [#45](https://github.com/dinkuskit/ship/pull/45) [`d014509`](https://github.com/dinkuskit/ship/commit/d01450994aa2e1c974d192445d9a065d604e8372) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Shipping page: the package weight is a text field, so tenths of an ounce such as 28.5 are accepted (the browser's number field refused most of them and See prices did nothing); cancelling a sandbox label no longer promises a USPS refund, in the toast or in the label's Cancelled line.

- [#49](https://github.com/dinkuskit/ship/pull/49) [`5285057`](https://github.com/dinkuskit/ship/commit/5285057ab1eef3ed09de3b9b251bce4fb98a1f08) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - When Pitney Bowes does not confirm a label, Ship's page says what came back (the status, or which part of the answer it could not read), in plain words.

## 0.1.0-beta.1

### Minor Changes

- [#49](https://github.com/dinkuskit/ship/pull/49) [`45b42c7`](https://github.com/dinkuskit/ship/commit/45b42c7a0be8898028a9e9ad92320b4dd59a19d7) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Commerce's "Create shipping label" button lands on the store admin's Shipping page once the Ship plugin has called hosted Ship, opening that order; the plugin's "Open in Ship" links keep Ship's full page.

- [#49](https://github.com/dinkuskit/ship/pull/49) [`787552e`](https://github.com/dinkuskit/ship/commit/787552e67d9e26501d736385c3a9d4ea0ce02ea8) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Live labels show where they are: Pitney Bowes's tracking updates reach hosted Ship, a daily check asks about labels not yet delivered, and the Shipping page and Ship's own page read In transit, Out for delivery, Delivered or Problem.

### Patch Changes

- [#49](https://github.com/dinkuskit/ship/pull/49) [`5285057`](https://github.com/dinkuskit/ship/commit/5285057ab1eef3ed09de3b9b251bce4fb98a1f08) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - When Pitney Bowes does not confirm a label, Ship's page says what came back (the status, or which part of the answer it could not read), in plain words.

## 0.1.0-beta.0

### Minor Changes

- [#44](https://github.com/dinkuskit/ship/pull/44) [`e811875`](https://github.com/dinkuskit/ship/commit/e811875ada8d6a5029ff7b9dec3464ebfc9ef4df) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - The Ship plugin for the EmDash store admin: a Shipping page where Editors and
  Administrators see paid orders waiting for a label, see USPS prices, buy a
  label, print it in a new tab and cancel it, all through the hosted Ship
  service. The old sandbox test plugin is gone.

### Patch Changes

- [#45](https://github.com/dinkuskit/ship/pull/45) [`d014509`](https://github.com/dinkuskit/ship/commit/d01450994aa2e1c974d192445d9a065d604e8372) Thanks [@saariuslystoned](https://github.com/saariuslystoned)! - Shipping page: the package weight is a text field, so tenths of an ounce such as 28.5 are accepted (the browser's number field refused most of them and See prices did nothing); cancelling a sandbox label no longer promises a USPS refund, in the toast or in the label's Cancelled line.
