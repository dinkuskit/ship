# DinkusKit Ship

Shipping labels for DinkusKit stores on EmDash: the hosted Ship service at
ship.dinkuskit.com buys USPS labels from Pitney Bowes, and the Ship plugin puts
the everyday steps on a Shipping page in the store admin.

Two parts live here:

- **The Ship plugin** (this directory, Registry names `dinkus-ship` and
  `dinkus-ship-beta`): a sandboxed EmDash plugin with two admin pages,
  "Shipments" and "Shipping settings". Editors and Administrators see the paid orders handed over to
  Ship, see USPS prices, press Buy label, Print label (the PDF opens in a new
  tab) and Cancel label. It keeps no label data: every click reads from, or buys
  through, hosted Ship, so the two can never disagree. Its private `sync` route
  is how the store's own code hands paid orders to Ship and bought labels back
  to Commerce ([the handoff contract](docs/contracts/ship-sync-v1.md)). GrillTrack
  `ship-registry-plugin-001`, [the decision](docs/decisions/ship-registry-plugin.md),
  [the wire contract](docs/contracts/ship-plugin-v1.md).
- **The hosted Ship service** ([`service/`](service/README.md)): the Cloudflare
  Worker behind ship.dinkuskit.com. It takes the store's orders, buys, keeps and
  cancels labels, and serves the owner's own pages
  (Sign in with DinkusKit.com): Settings, the owner's Pitney Bowes postage
  account, refunds and label history. It is the full path and the fallback
  when the plugin is not installed. A developer can also run it on their own
  Cloudflare account ([steps](docs/self-hosting.md)).

## Kit direction

The organization [vision](https://github.com/dinkuskit/.github/blob/main/VISION.md)
and [scope and planning](https://github.com/dinkuskit/.github/blob/main/ROADMAP.md)
set the direction of independently useful, connected tools. Ship remains
optional to install. It connects to DinkusKit.com on its own, with no other
plugin connected first; its intake accepts Commerce orders, and external order
intake still needs a focused design and proof. The direction does not
widen the current provider scope or authorize unattended label purchases.

## Status

Released: the Ship plugin `dinkus-ship@0.2.0` on the EmDash Registry, 21 Oct
2026 ([release](https://github.com/dinkuskit/ship/releases/tag/v0.2.0),
[changes](CHANGELOG.md)). Its beta, `dinkus-ship-beta@0.2.0-beta.1`, passed all
eight live test journeys on the beta store, including both ship paths ("Buy a
label in the store admin" and "Buy and ship" on ship.dinkuskit.com), in
[run 18](https://github.com/saariuslystoned/SaariusSkills/actions/runs/39533111037)
on 21 Oct 2026.

Hosted Ship runs on the Pitney Bowes sandbox: labels are sandbox labels and
nothing is charged. Live postage is not on yet
([service status](service/README.md)).

## How a label gets bought from the store admin

1. An Administrator presses **Connect** on the Shipping page and the business
   owner presses Approve at DinkusKit.com. When the
   store is already connected, the page offers **Finish setup** instead, with no
   second Approve. Either way Ship turns on for the store, and DinkusKit.com
   gives the plugin its own store key, good only for Ship's passes, which
   the plugin keeps in its encrypted settings. Nobody pastes a key.
2. The plugin trades the key at `https://dinkuskit.com/api/store-passes` for a
   5-minute `ship:admin` pass and reuses that pass for later clicks for up to a
   minute, so a burst of clicks shares one trade and a Disconnect at
   DinkusKit.com stops clicks within a minute. The key never goes to Ship or a
   store page.
3. With the pass, the plugin asks Ship for the orders, prices, the label, a
   print link or a cancel. Ship buys from Pitney Bowes with DinkusKit's developer
   keys and the store's own postage account; TEST orders get free sandbox labels
   (or practice labels) and never live postage.
4. The store hands the label to Commerce within a few minutes, and Commerce
   marks the order Completed with the tracking number, exactly as from Ship's own
   page. The Store emails plugin then tells the shopper.

## Develop

Node 24 (see `.nvmrc`; `>=24.15.0 <25`, the lowest Node 24 EmDash's registry
verifier runs on). To move an existing Node 22 checkout, switch Node (mise, nvm
and fnm read `.nvmrc`; `node --version` must print v24.x) and run `npm ci`
again here and in `service/`, since `node_modules` installed under Node 22
fails the engine check. Cloud sessions get Node 24 from the environment's
setup script; the session hook installs nothing on another Node.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test            # builds the plugin, runs the 128 KiB Registry bundle check, then the tests
bin/verify-ship quick  # the feature map check, then the above; CI runs this on every pull request
bin/verify-ship full   # quick plus the hosted service's checks, the order handoff end to end and a dry release preparation
```

[FEATURE_MAP.md](FEATURE_MAP.md) maps Ship's surfaces to their files, entry points,
driver actions, success states and verifier tier. `bin/verify-ship quick` starts by
checking it against the tree (`scripts/check-feature-map.mjs`), and the Repository
contract workflow runs that tier on every pull request and push to main, next to CI.

`src/plugin.ts` is the Registry entry; `src/admin.ts` routes the Shipping
page's clicks, `src/pages.ts` draws the Block Kit pages, `src/sync.ts` is the
order handoff and `src/ship.ts` talks to DinkusKit.com and Ship. The manifest is `emdash-plugin.jsonc`. The plugin
CLI's declaration build needs TypeScript's JavaScript API, so this directory
pins TypeScript 6; the service under `service/` type-checks on TypeScript 7.

Releases go through Changesets and the EmDash Registry: see
[docs/RELEASING.md](docs/RELEASING.md).

## Install type

See [what ships and where it runs](https://dinkuskit.com/docs/developers/contribute#what-ships-and-where-it-runs)
for the boundaries between Registry plugins, hosted services, the template,
the playground and developer-only test tools. Beta and stable plugin artifacts
do not include those developer preview controls.

DinkusKit plugins ship as EmDash Registry plugins: sandboxed and installed from
the plugin Registry. The Registry build is the supported product. The old
local sandbox test plugin that used to live in this directory was removed when
the real plugin was built (decision 7 of `ship-registry-plugin-001`); its dated
proofs stay under `proof/` as history.

## Decisions and history

- [Ship plugin in the store admin](docs/decisions/ship-registry-plugin.md)
- [Charter](docs/CHARTER.md)
- [Run Ship on your own Cloudflare account](docs/self-hosting.md)
- [Feature map](FEATURE_MAP.md)
- [USPS feasibility research, 2026-09-30](docs/research/usps-feasibility-20260930.md)
- [Minimal Commerce–Ship contract](docs/contracts/commerce-ship-v1.md)
- [Vendor, account, and funding brief](docs/decisions/vendor-account-funding-brief.md)
- [Public citations](docs/CITATIONS.md)
- GrillTrack ledger: [`.grilltrack/ledger.json`](.grilltrack/ledger.json)

Commerce owns merchant-configured checkout shipping charges and manual
fulfillment. Ship owns labels. Ship cannot depend on Inventory. Paid Commerce
totals stay immutable and distinct from postage. Pitney Bowes is the postage
provider: one DinkusKit developer account, each owner their own postage account
(decision 2a).
