---
"@dinkuskit/ship": minor
---

Hosted Ship can run on the owner's own Cloudflare account: set `ACCOUNT_URL` to the owner's HTTPS sign-in service to verify its passes and send PKCE sign-ins there, use the owner's own Pitney Bowes developer keys as Worker secrets, and follow the new self-hosting guide and example Wrangler settings. With `ACCOUNT_URL` unset, ship.dinkuskit.com is unchanged.
