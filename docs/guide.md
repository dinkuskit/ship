# Ship integration and development

[Back to Ship](../README.md)

[Plugin and service](#plugin-and-service) ·
[Status and installation](#status-and-installation) ·
[How a label gets bought from the store admin](#how-a-label-gets-bought-from-the-store-admin) ·
[Develop](#develop) ·
[Decisions and history](#decisions-and-history)

## Plugin and service

- **The Ship plugin** (repository root, Registry names `dinkus-ship` and
  `dinkus-ship-beta`): a sandboxed EmDash plugin with two admin pages,
  "Shipments" and "Shipping settings". It calls Pitney Bowes with the store's own
  keys and nobody else, and keeps orders, labels, PDFs and settings in EmDash's
  plugin storage. Its private `sync` route is how the store's own code hands paid
  orders to Ship and bought labels back to Commerce
  ([handoff contract](contracts/ship-sync-v1.md)).
- **The hosted Ship service** ([`service/`](../service/README.md)): the Cloudflare
  Worker behind ship.dinkuskit.com. Stores on plugin 0.5.0 and older still use it
  ([their wire contract](contracts/ship-plugin-v1.md)), and some run it
  [themselves](self-hosting.md). This version of the plugin never calls it.

## Status and installation

The [release workflow](../.github/workflows/release.yml) publishes
`dinkus-ship` to the EmDash Registry, then mirrors the version tag to
`@dinkuskit/ship` on npm in a separate job. Install it from the Registry, or, if
you manage the store's EmDash configuration in code:

```sh
npm install @dinkuskit/ship
# or
pnpm add @dinkuskit/ship
```

The package exports a sandboxed plugin descriptor. Ship uses the Pitney Bowes
sandbox only: nothing is charged and no label can be mailed.

## How a label gets bought from the store admin

1. An Administrator saves the store's Pitney Bowes keys. Ship signs in with them
   first, then keeps them in an encrypted setting, tied together so a value
   swapped in by hand is refused.
2. **See prices** asks for the three USPS services at once. The prices carry a
   fingerprint of the order version, both addresses and the package; if any of
   them changed, Ship throws the prices away.
3. **Buy label** saves the purchase under the transaction ID it will send, then
   moves the order's one claim to it, and only then asks Pitney Bowes. Two presses
   cannot both win the claim, and a lost answer is looked up by that ID.
4. **Print label** opens the public `label` route with a signed token for that one
   label, good for five minutes. Ship keeps a copy of the PDF after the first print.
5. The store's next `sync` hands the label to Commerce, which marks the order
   Completed.

Plugin storage has no transaction across rows. `src/store.ts` starts with the rules
that make each step safe to stop after; keep to them.

## Develop

Node 24 (see `.nvmrc`; `>=24.15.0 <25`, the lowest Node 24 EmDash's registry
verifier runs on). To move an existing Node 22 checkout, switch Node (mise, nvm
and fnm read `.nvmrc`; `node --version` must print v24.x) and run `npm ci`
again here and in `service/`, since `node_modules` installed under Node 22
fails the engine check. Cloud sessions get Node 24 from the environment's
setup script; the session hook installs nothing on another Node.

```sh
npm ci --ignore-scripts
npm --prefix service ci --ignore-scripts  # also needed for the full check
npm run typecheck
npm test            # builds the plugin, runs the 128 KiB Registry bundle check, then the tests
bin/verify-ship quick  # the feature map check, then the above; CI runs this on every pull request
bin/verify-ship full   # quick plus the hosted service's checks, the plugin in EmDash's own sandbox and a dry release preparation
```

[FEATURE_MAP.md](../FEATURE_MAP.md) maps Ship's surfaces to their files, entry points,
driver actions, success states and verifier tier. `bin/verify-ship quick` starts by
checking it against the tree (`scripts/check-feature-map.mjs`), and the Repository
contract workflow runs that tier on every pull request and push to main, next to CI.

`src/plugin.ts` is the Registry entry; `src/admin.ts` and `src/settings.ts` handle
the two pages, `src/pages.ts` draws them, `src/store.ts` keeps orders and labels,
`src/pitney.ts` talks to Pitney Bowes, `src/print.ts` serves PDFs, `src/sync.ts` is the
order handoff and `src/budget.ts` keeps every request inside the sandbox's 30 calls. The manifest is `emdash-plugin.jsonc`. The plugin
CLI's declaration build needs TypeScript's JavaScript API, so this directory
pins TypeScript 6; the service under `service/` type-checks on TypeScript 7.

Releases go through Changesets and the EmDash Registry: see
[docs/RELEASING.md](RELEASING.md).

## Decisions and history

- [Ship plugin in the store admin](decisions/ship-registry-plugin.md)
- [Charter](CHARTER.md)
- [Run Ship on your own Cloudflare account](self-hosting.md)
- [Feature map](../FEATURE_MAP.md)
- [USPS feasibility research, 2026-09-30](research/usps-feasibility-20260930.md)
- [Minimal Commerce–Ship contract](contracts/commerce-ship-v1.md)
- [Vendor, account, and funding brief](decisions/vendor-account-funding-brief.md)
- [Public citations](CITATIONS.md)

Commerce owns merchant-configured checkout shipping charges and manual
fulfillment. Ship owns labels. Ship cannot depend on Inventory. Paid Commerce
totals stay immutable and distinct from postage. Pitney Bowes is the postage
provider, with each store's own developer account and keys.
