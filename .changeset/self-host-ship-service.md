---
"@dinkuskit/ship": minor
---

A store that mounts Ship from npm in its own code can now use a Ship service on its own Cloudflare account, by declaring and saving a `serviceOrigin` setting. Registry installs are unchanged: they have no such setting and always use ship.dinkuskit.com. The steps are in docs/self-hosting.md.
