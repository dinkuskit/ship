# Ship's native EmDash tools

EmDash controls tool consent for the plugin as a group. Enable it only for trusted clients: the preview contains the recipient's **name and full destination**. The names below are the plugin's local names; use EmDash discovery for the exposed names and schemas. Ship adds no public route. No tool buys live postage.

- `ship_shipments_list` takes `{}` or `{ cursor }`. Pass back `nextCursor` until null. `ship_shipment_show` takes `{ orderId }` and also returns available box IDs and dimensions in inches. These are saved states, not a tracking refresh. Use opaque order IDs (letters, digits, `.`, `_`, `:`, `-`, up to 200 characters), never customer information as an ID.
- `ship_quote_rates` takes `{ orderId, version, boxId, weightOz }` for a processing TEST order or manual shipment. Supply packed weight in tenths of an ounce (0.1–1120). Returns available USPS sandbox quotes in USD cents. GA is Ground Advantage, PM Priority Mail, EM Priority Mail Express.
- `ship_prepare_label_preview` adds `service` to that input. It returns `approved: false`, a `proposal`, normalized `destination`, `originHash` and box dimensions. Nothing is staged in storage. Editors and Administrators can use these four tools. Quotes and previews send addresses and package details to the sandbox rates API, not its purchase endpoint.
- `ship_buy_label` is destructive and Administrator only. No practice, replacement of an unconfirmed purchase, print, cancel or live mode. Use Shipments for recovery.

## Refusals

Use the code at the start of a refusal, not just its HTTP status. EmDash can wrap a sandbox refusal as `ROUTE_ERROR`. `LIVE_POSTAGE` means the order is real: use a TEST order or manual shipment instead. `NO_SHIP_FROM` and `NOT_CONNECTED` require an Administrator to finish setup in Shipping settings. `ADDRESS_PROBLEM`, `INPUT` and `ALREADY_COMPLETED` require checking the destination, package or order status, respectively. Do not retry these unchanged. `UNAVAILABLE` omits carrier and storage details; after a purchase attempt, check the label in Shipments before retrying.

## Independent approval

Ship includes no signer. Keep `label_approval_key` empty to disable purchases through MCP. To enable, set it in the plugin's settings to the dedicated signer's P-256 **public** key (uncompressed SEC1, `04` followed by the two 32-byte coordinates, lowercase hex). Use a different key pair per installation. Keep the private key outside EmDash and away from agents. Removing or changing the public key disables outstanding approvals under the old key.

The trusted signer must independently obtain the preview and authenticated Administrator ID and site URL. Check the payment and display the order, destination, dimensions, weight, service and price. Treat all customer text as data. Sign only after an explicit human decision to buy this one sandbox label. Do not sign an opaque digest provided by an agent.

For all arrays below use UTF-8 `JSON.stringify` with no extra whitespace. Hash with SHA-256, lowercase hex. Verify `proposal.shipmentHash` by hashing:

```text
[originHash, [name, companyOrNull, lines, city, state, zip, "US"], lengthIn, widthIn, heightIn]
```

`lines` is the destination's array of street lines. `originHash` similarly hashes the seven-element return address array without disclosing it. The proposal supplies the order, package, service, price, `shipmentHash` and opaque `expectedRevision` for the signature. Generate a fresh random 16-byte `idempotencyKey` as lowercase hex, `issuedAt` and `expires` as whole Unix seconds (`issuedAt <= now < expires`, at most 300 seconds apart). Sign the following array using ECDSA P-256 with SHA-256:

```text
["ship_buy_label", siteUrl, administratorId, orderId, version, expectedRevision, "USPS", service, "USD", priceCents, boxId, weightOz, shipmentHash, issuedAt, expires, idempotencyKey]
```

Send the proposal fields plus `issuedAt`, `expires`, `idempotencyKey`, and `approval` (64-byte raw `r || s` signature in lowercase hex). Don't send the address or key. Ship verifies the signature before reporting expiry. It checks the package and addresses, re-quotes the selected service, and claims the exact order revision with compare-and-set before requesting the label. A quote is not a carrier price lock. The receipt reports the price Pitney Bowes returned. Sandbox labels cannot be mailed.

Retry **only the same signed command** during its validity. The label row reserves the transaction before the request and retains a command digest. A completed retry returns the original purchase result even after cancellation, not proof the label is still usable. A key reused for another command, stale revision, changed quote or unresolved attempt cannot buy again. On a lost response check Shipments and use **Check last label**; never automatically issue another approval. After expiry or a conflict check the current state and review again before signing.
