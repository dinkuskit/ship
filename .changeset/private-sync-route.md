---
"@dinkuskit/ship": minor
---

Ship connects to DinkusKit.com on its own, with no other plugin connected first, and has a private `sync` route that lets the store's own code hand paid orders to Ship and bought labels back to Commerce with Ship's own store key. Repeated, late and out-of-order handoffs change nothing twice, and Ship being down never stops a sale. The Store emails plugin sends the one shipping email: Ship no longer gets the shopper's email address through the handoff.
