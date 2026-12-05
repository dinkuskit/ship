---
"@dinkuskit/ship": patch
---

Hosted Ship: when a bought label's first PDF download from Pitney Bowes fails, keep trying the same original link in the background inside its 24-hour life, so the label stays printable after that link expires. A cancelled label is never retried, Pitney Bowes is never called after the link expires, and Print then says the link has expired and to check the order status before cancelling the label. Ship does not replace labels on completed orders.
