---
"@dinkuskit/ship": patch
---

Three ways a store could pay for a second label are closed in hosted Ship, and the plugin keeps replacement recovery working for unverified purchases past 24 hours. A label USPS shows in transit, out for delivery or delivered can no longer be cancelled. A label Pitney Bowes sold is recorded from its shipment id, tracking number and price even when its PDF link is missing or on a host Ship does not open. Ship looks up a purchase whose answer was lost by itself while Pitney Bowes can still answer (24 hours); after that a missing label counts as unknown (`LAST_LABEL_UNVERIFIED`), and both Ship's order page and the plugin's Shipping page require explicit confirmation that the owner checked their Pitney Bowes transactions before buying again. Replaced transaction ids are kept. Existing stores gain three columns and one table, with no change to saved rows.
