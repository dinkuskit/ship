---
"@dinkuskit/ship": patch
---

A label cancellation Pitney Bowes does not confirm — its answer lost after Ship asked — no longer leaves the label looking bought while Commerce completes the order with tracking that may already be voided. Ship holds the label as `cancel_pending`: `GET /v1/labels` keeps its unacknowledged event from Commerce, the Shipments page and Ship's own order page show **Cancellation unconfirmed** with **Check cancellation** and no Print or replacement label, and checking asks Pitney Bowes again — a confirmed or already-cancelled answer finishes the cancel, and a definite refusal makes the label bought again so its tracking goes to Commerce as before. Confirmed cancels and definite refusals behave exactly as before, and a label Commerce already picked up is never rewritten.
