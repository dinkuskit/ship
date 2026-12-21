# Label idempotency and rate-shop hardening (14 Dec 2026)

Route: token-router claim `clm-20261214T132808Z-f105f5b2`, lane `aiworker01-ship-idemp`
(aiworker-01). Branch `feat/ship-label-idempotency-hardening-20261214` from `origin/main`
`05586aaee93b73d3392e21947a9ff6eefb8e7062`, worktree
`~/Developer/worktrees/ship-feat-ship-label-idempotency-hardening-20261214`.

No real label was bought and no live Pitney Bowes call was made: every test stands in for
Pitney Bowes with a mocked `fetch`. Only `service/src/pitney.ts` changes; it overlaps neither
open PR #130 (charter/PR template) nor #131 (`src/shipping-plan.ts`), nor #122's files.

## Audit

Paths read: `service/src/pitney.ts` (`call`, `quote`, `buy`, `findPurchase`, `voidLabel`,
`reprintShipment`), `service/src/store.ts` (`quoteLabel`, `buyLabel`, `postageLabel`,
`finishPurchase`, `cancelLabel`), and the purchase/lookup specs in `service/spec`.

| Finding | Verdict | Change |
| --- | --- | --- |
| A pass PB rejects (HTTP 401) stayed cached for its full life (`expiresIn`, 36,000 s in the stand-in) for every quote, purchase, lookup, cancel and tracking call; only reprint dropped it. Every retry hit the same dead pass. | accepted | `call` forgets the pass it used when PB answers 401; reprint's own copy of that is removed. |
| `buy` turned a sign-in failure inside `call` (pass lapsed or dropped since `buy`'s own sign-in) into `unknown`, so an attempt whose POST was never sent was kept as an unknown purchase that needs a carrier lookup. | accepted | A `PitneyError` from `call` can only come from sign-in before `fetch`, so `buy` rethrows it (`not_started`). |
| `buy` called a 401 on the POST a refusal by PB (`PITNEY_BOWES_REFUSED`, 422). PB read no purchase; the fix is to sign in again. | accepted | 401 on the POST is `not_started` (503, "try again"); the open attempt is still deleted, as before. |
| Rate shop fallback: `quote` called **every** 4xx a refusal, so a 401/403 (sign-in) or 408/429 (timeout/throttle) on one service showed it as "not available for this package" and steered the owner to another service. | accepted | 401/403/408/429 are `not_started`: the whole quote fails with "try again". Other 4xx stay refusals. |
| `quote` priced `rates[0]` without checking it was the service and carrier asked about. | accepted | A rate naming another `serviceId` or carrier, or with no positive numeric price, is no price (`not_started`). |
| A carrier lookup (`findPurchase`) that misses (404) right after a lost purchase answer leads to **Buy a new label**; PB may still be finishing the original POST (Ship's 15 s timeout does not stop PB). | needs-proof / human decision | Not changed: the owner already confirms every replacement, and a settle window would change the recovery flow and many specs. Routed in `ROUTE_REQUESTS.md`. |
| Purchase idempotency (`x-pb-transactionid`, `purchases` row, `purchaseWrites`/`purchaseLookups` locks, `refuseIfLabeled` re-check after awaits, `finishPurchase` dedupe on `shipment_id`) and void (`cancel_pending`, single-flight cancel) | rejected as gaps | Already covered by existing specs (`admin.spec.ts`, `owner.spec.ts`, `pitney.spec.ts`); no change. |
| Strict typing | checked | No `any` in `service/src`; the new parser reads `unknown` with type guards. `npm run typecheck` (tsc 7) passes. |

## Tests

New tests, each failing on main's `service/src/pitney.ts` and passing on this branch:

- `pitney.spec.ts` "a pass Pitney Bowes rejects (401) is forgotten, so the next quote, purchase or lookup signs in afresh"
- `pitney.spec.ts` "buy: a sign-in that fails inside the purchase call never sent the POST, so it is not_started, not an unknown purchase"
- `pitney.spec.ts` "quote: a throttled, timed-out or unauthorized rate request fails the rate shop instead of hiding the service"
- `admin.spec.ts` "a throttled rate makes the plugin try prices again instead of showing that service as not available"
- `admin.spec.ts` "a purchase Pitney Bowes rejects with 401 buys nothing, leaves no open attempt, and the next purchase signs in afresh"

- [main.txt](main.txt): the five tests against `origin/main`'s `service/src/pitney.ts`: 5 failed.
- [branch.txt](branch.txt): the same tests on this branch: 5 passed.
- [verify.txt](verify.txt): summary of `bin/verify-ship full` on this branch (quick tier, service typecheck, 198 service tests, builds, entry check, dry release prep, release-authority proof).

Reproduce from `service/`:
`npx vitest run spec/pitney.spec.ts spec/admin.spec.ts -t "forgotten|sign-in that fails|throttled|401 buys" --reporter=verbose`.

## Gates

Merge is human-gated (`WAITING_FOR_HUMAN`). Deploying the hosted service is a separate
human-gated step; this PR does not deploy.
