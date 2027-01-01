# DinkusKit Ship charter

Recorded 2026-09-30. Supersedes the 2026-09-25 parking-lot wording in this file.
Current intention, not law. Product locks below are recorded in the GrillTrack
ledger at [`.grilltrack/ledger.json`](../.grilltrack/ledger.json) and its
append-only [`.grilltrack/events.jsonl`](../.grilltrack/events.jsonl). A
recommendation is not a vendor, account, or funding selection.

## Confirmed product locks

These choices were confirmed before this documentation cycle. They are not
reopened here.

- Commerce includes merchant-configured free or flat-rate checkout shipping
  charges and manual fulfillment and tracking.
- Optional Registry-enabled DinkusKit Ship owns automation.
- Usable U.S. domestic USPS label purchase and printing inside DinkusKit is
  required for coordinated Commerce v1 launch, even though Ship installation
  is optional.
- International labels are unavailable in this slice. UPS, FedEx, and broader
  integrations are later work.
- The merchant reviews shipping address, package weight and dimensions,
  service, and price, then explicitly clicks Buy label and prints.
- Automatic purchase on packed or ready events is later work. Automatic
  physical printing is distinct and is not a new unattended v1 gate.
- Pitney Bowes is the selected provider direction for the next integration
  boundary. Accounts remain merchant-managed and merchant-funded; merchant
  payment of extra provider fees is preferred, while subsidy amounts are not
  approved.
- Ship cannot depend on Inventory.
- Commerce owns canonical order and monetary totals. The shopper shipping
  charge and actual postage are distinct. Paid totals are immutable.
- `label_created`, `dispatched`, and `delivered` are separate states.
- The September documentation cycle authorized neutral charter, research and
  contract documents. That historical limit is superseded for the explicitly
  approved October 8 installed workflow slice below. The package remains private `0.0.0`.

See [research](research/usps-feasibility-20260930.md), the
[Commerce–Ship contract](contracts/commerce-ship-v1.md), and the
[vendor, account, and funding brief](decisions/vendor-account-funding-brief.md).

## Locked negatives

- This repository does not own on-hand, reserved, or location stock. That is
  Inventory.
- This repository does not own payment capture. That is Payments.
- No npm publish. No production cutover.
- No provider account, postage purchase, printer-client install, or device
  change is authorized by this charter.

## What is no longer an open shape question

The 2026-09-25 open questions — whether Ship is a provider router or a custom
implementation, and whether Commerce ships a built-in checkout or relies on a
plugin — are superseded by the confirmed locks above. Commerce owns the
checkout shipping charge. Ship owns optional automation, including the USPS
label purchase and print capability required for coordinated Commerce v1.

## Approved October 8 workflow slice

Bobby authorized private installed Ship workflow and durable label operations,
with independent provider and installed-proof owners. The slice implements
injected trusted order/authority/storage/provider ports and explicit offline
fixtures; it does not invent a Commerce handoff. Stacked PRs and review triggers
are authorized; merge, deployment, Registry publication, account/access changes,
credentials and real postage remain excluded. Historical proposed service,
package and numeric limits remain proposals. The existing PB lab PM/PKG/8x11
scope is retained solely for these tests.

Actual Commerce lacks shipping destination, consent evidence, order revision and
stable shop identity. Core also lacks a Block Kit authenticated label asset bridge.
Those are external prerequisites. See [installed workflow contract](contracts/installed-ship-workflow.md).

Do not connect a provider, create an account, or start live postage work from this
slice. Ship stores one merchant-managed U.S. ship-from address per store;
structural saving does not imply provider readiness.

## Direct Pitney Bowes plugin

After 0.5.0 the Registry plugin is complete by itself: the merchant pastes their own
Pitney Bowes developer keys, and the plugin prices, buys, prints, tracks and cancels
with them from EmDash's own storage, without DinkusKit.com, hosted Ship or Commerce
(a manual shipment). This replaces "do not connect a provider" above for the plugin.
Everything else holds:

- **Sandbox only.** The manifest's hosts, the saved `mode` and the label host are the
  sandbox's. Live postage needs its own approval, its hosts in the manifest and a second
  `mode`.
- Until then a real order gets no label. A sandbox label has a tracking number, and
  handing it to Commerce would complete a real order that was never mailed.
- The merchant still reviews the price and presses Buy label. Nothing buys by itself.

## Narrow local exception

The package-private PB sandbox interface experiment is permitted only as a
loopback, synthetic, no-funding test surface. It is not a provider router,
Commerce implementation, production contract, or product-shape decision. It
does not select a vendor, account, or funding model, and must not silently
overwrite the reconciled GrillTrack history.

## Narrow WHAT / Unconstrained HOW

### Hard Admission Gate on WHAT (5 Binary Checks)

Default **NO** to any added or altered merchant- or integrator-facing surface
(UI screen/control, setting, CLI flag, env var, public API route/field, or
operator-visible schema). Merge only when all 5 are **YES**:

1. **Evidence of Need:** Linked public issue shows recurring friction or cash,
   payment, or inventory correctness risk.
2. **Subtract First:** Proven it cannot be solved by deleting, collapsing, or
   fixing an existing screen, workflow, or default.
3. **Zero-Config / Minimum Delta:** Works safely out of the box with zero new
   required settings or knobs; every added surface element is necessary.
4. **Explicit Bounded State & Compatibility:** Finite explicit states; retained
   workflows and rollback/migration recovery paths are tested.
5. **Maintainer Admission:** Explicit maintainer approval of this exact surface
   delta recorded in `.grilltrack/ledger.json` (and `FEATURE_MAP.md` if
   visible).

**Middle-ground rules:**
- **New shipped config flag / env knob for an optimization:** Reject by default
  (benchmark both paths, hardcode the winner). Any exposed knob **is WHAT**.
- **Purely internal schema migration** (e.g., covering index, zero operator
  steps, zero payload diff, safe under mixed-version/retry): **HOW**.
- **Deleting a screen or knob (Subtraction):** Fast-track **WHAT** (prove
  retained workflows still pass + transition path + maintainer approval).

### Unconstrained HOW — PDI Route Packet

`HOW`-only PRs do not require `.grilltrack/ledger.json` edits. Keep the `10x`
search anchor separate from the predeclared keep threshold (never make `10x` a
hard CI gate), and mechanically verify `git diff` touches **zero** declared
read-only oracle/fixture paths:

```markdown
# PDI Route Packet: <Title>

## 1. Frozen WHAT (Immutable Contract & Boundary)
- **Editable Scope:** `<allowed paths/modules>`
- **Frozen Surface:** Zero changes to public APIs, CLI/env flags, UI flows, wire formats, or operator-visible schemas.
- **State / Invariant Contract:** `<explicit state-machine, property invariants, or precision/compatibility bounds>`

## 2. One Scalar Metric & Ambitious Anchor
- **Primary Metric:** `<single scalar + unit, up or down>` | **Command:** `<deterministic command>`
- **Baseline -> Anchor -> Keep Threshold:** `<B>` -> **`<10x-style PDI anchor>`** | **Keep iff:** `<predeclared repeatable win>` (never make `10x` a hard CI gate).
- **Budget:** `<time or N trials>`

## 3. Hard Anti-Gaming Correctness Oracle (Read-Only Paths)
- **Read-Only Oracle/Fixture Paths:** `<exact paths>` *(keep/revert harness MUST mechanically verify `git diff` touches ZERO of these paths)*.
- **Gate Command (must exit 0):** `<unit + conformance/invariant + negative/retry/concurrency checks>`
- **Held-Out Check:** `<seed or fixture outside inner tuning loop>`

## 4. Forbidden Tactics
- No editing/weakening oracle, benchmark, or fixture files; no new config flags/fallback soup; no silent precision/validation/security cuts; no secrets or private data in public output.

## 5. Keep / Revert / Stop / Escalate
- **Keep** iff oracle exits `0`, zero read-only path edits, metric beats keep threshold repeatably, and complexity stays flat or drops.
- **Revert** immediately on oracle failure, noise wash, or dead scaffolding.
- **Stop & Escalate** at budget exhaustion or if a `>2x` win requires changing `WHAT` (propose the surface change separately; never widen scope mid-run).
```
