---
"@dinkuskit/ship": patch
---

Enforce composite `(tracking, site, label_id)` ownership with conflict quarantine in `TrackingIndex`, make `StoreShipping` purchase/cancel `tracking_work` staging atomic and `tracking_rev`-fenced, fence `recordDelivery`, and admit tracking webhooks through a durable inbox with pre-dispatch re-verification.
