# Route requests

## 1. Settle window before a lookup miss offers a replacement label (needs-proof, human decision)

- Lane: Ship hosted service; mode `suggest` until the owner decides; mutation owner: next assigned Ship worker.
- Question for the owner: after a purchase whose answer was lost (`PITNEY_BOWES_NO_ANSWER`),
  should **Check last label** treat a Pitney Bowes "not found" (404) within a short window of the
  original attempt (for example 2 minutes from `purchases.created_at`) as "still checking, try
  again in a minute" instead of offering **Buy a new label**?
- Why: Ship stops waiting after 15 s, but Pitney Bowes may still finish that POST. A miss inside
  that window is weak evidence that nothing was bought; the owner's confirmation is the only
  thing standing between it and a second label.
- Recommendation: yes, a 2-minute window, because it costs the owner at most one extra press on a rare path. Tradeoff: the recovery specs in
  `service/spec/admin.spec.ts` and `owner.spec.ts` that look up a lost purchase straight away
  would need to age the attempt first.
- Smallest proof first: a sandbox experiment (no live postage) that times out a POST on purpose
  and polls `GET /v1/shipments?originalTransactionId=` to measure how soon the shipment appears.
- Stop condition: decision recorded; implement only after the owner says yes.
