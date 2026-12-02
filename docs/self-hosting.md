# Run Ship on your own Cloudflare account

Ship normally runs for you at ship.dinkuskit.com. If you would rather run the
Ship Worker yourself, this guide puts the same code on your own Cloudflare
account, with your own sign-in service and your own Pitney Bowes developer
account. Nothing here changes the hosted service: a Worker with no
self-hosting settings behaves exactly as ship.dinkuskit.com does today.

You need: a Cloudflare account, a domain on that account for Ship (for
example `ship.example.com`), Node 24, and a sign-in / pass service that can
issue the passes Ship checks (see step 4). Pitney Bowes labels also need a
Pitney Bowes developer account (step 5). Work through the steps in order and
do not skip the checks at the end.

## 1. Get the code and check it works on your computer

```sh
git clone https://github.com/dinkuskit/ship.git
cd ship/service
npm ci --ignore-scripts
npm run typecheck
npm test
```

The tests run Ship locally with pretend sign-in and Pitney Bowes services.
They never call the real ones, and nothing is deployed yet.

## 2. Make your Worker settings file

Copy the ready-made example and edit the copy:

```sh
cp wrangler.self-hosted.example.jsonc wrangler.self-hosted.jsonc
```

Plain Worker variables have one owner: `wrangler.self-hosted.jsonc`. Set
every plain variable (`ACCOUNT_URL`, `ACCOUNT_AUDIENCE`, `PB_ENVIRONMENT`,
and any other) only in that file. Do not set plain variables in the
Cloudflare dashboard under **Settings → Variables and Secrets** — the
dashboard is for secrets only. Because the file owns plain variables,
deploys happen without `--keep-vars`: a plain variable set in the dashboard
instead of the file is removed on deploy, so always put the value in the
file.

In `wrangler.self-hosted.jsonc`, change three things:

- `name` — pick a name for your Worker, such as `my-ship`.
- `routes` — your Ship domain, such as `ship.example.com`. The domain must
  already be on your Cloudflare account.
- `ACCOUNT_URL` — the web address of your sign-in service (step 4).

Leave everything else as it is. In particular, keep the two storage entries
under `durable_objects` and the matching `migrations` list: they give each
store its own private database (a Durable Object with SQLite storage) and
one shared list that matches tracking numbers to stores. Cloudflare makes
that storage the first time you deploy. Keep the daily `triggers` entry
too: it asks Pitney Bowes once a day where each live parcel is.

> From this point the commands below deploy to, or change, **your**
> Cloudflare account. Only run them when you are ready, and check the
> account name in each prompt before you press Enter.

## 3. Add the secret Ship needs to keep people signed in

Ship signs its own sign-in cookies with a long, random secret. Make one
with a password manager (32 characters or more), keep it there, and give
it to your Worker (replace `my-ship` with your Worker name):

```sh
npx wrangler secret put SHIP_SESSION_SECRET --name my-ship --config wrangler.self-hosted.jsonc
```

The command asks you to type or paste the value. It goes straight to
Cloudflare. Never put secret values in the settings file or in this
repository.

## 4. Point Ship at your sign-in service

Ship does not hold passwords. Two kinds of callers prove who they are with
short-lived signed passes from a sign-in service: Commerce and the Ship
plugin send store passes (`ship:orders` and `ship:admin`), and your
browser signs in through a "prove it on the sign-in site, come back with a
one-time code" flow (PKCE) for an owner pass (`ship:labels`).

Set one Worker variable to your service's address:

| Variable | Value |
| --- | --- |
| `ACCOUNT_URL` | The `https://` origin of your sign-in service, such as `https://accounts.example.com`. No path, no trailing words, `http://` is refused. |

Ship then uses these addresses on your service, the same paths the hosted
service uses:

| Purpose | Address on your service |
| --- | --- |
| Issuer name written in every pass (`iss`) | `<ACCOUNT_URL>/account` |
| Public keys Ship checks passes against | `<ACCOUNT_URL>/account/.well-known/jwks.json` |
| Sign-in page (browser, PKCE) | `<ACCOUNT_URL>/account/ship-sign-in` |
| Code-for-pass and refresh route | `<ACCOUNT_URL>/api/ship-sign-in/token` |

Your service must meet the same contract the hosted one does, which
[`service/README.md`](../service/README.md) spells out in "The owner's
label page" and "What Commerce calls": passes are ES256, the audience is
`ACCOUNT_AUDIENCE` (`dinkus-ship` unless you change it), the store is the
pass's `site_id`, and the sign-in page sends the browser back to
`https://ship.example.com/auth/callback` (your domain) with the one-time
code. Ship posts that code to the token route and checks the returned
pass against the public keys.

Notes that keep you safe:

- Only this one configured service is trusted. A pass from a different
  issuer — including the hosted `https://dinkuskit.com` — is refused, and
  nothing in a request can name a different issuer.
- A wrong value (not `https://`, a username or password in the address, a
  `?` query, or a path) turns sign-in off cleanly: Ship answers "not
  configured" (503) instead of trusting something it should not.
- If your service uses different paths, leave `ACCOUNT_URL` unset and set
  `ACCOUNT_ISSUER`, `ACCOUNT_AUDIENCE`, `ACCOUNT_JWKS_URL`,
  `ACCOUNT_SIGNIN_URL` and `ACCOUNT_TOKEN_URL` one by one instead. Every
  address still has to be `https://`.
- Leave all of these as the hosted values, with `ACCOUNT_URL` unset, and
  you have the hosted setup: `https://dinkuskit.com/account` is the issuer
  and the paths above sit on `https://dinkuskit.com`. That is exactly how
  ship.dinkuskit.com runs today.

Set `ACCOUNT_URL` in `wrangler.self-hosted.jsonc` (step 2), where every
plain variable belongs. Do not set it in the Cloudflare dashboard. It is a
plain variable, not a secret: it names your sign-in site, which browsers
are sent to anyway.

## 5. Use your own Pitney Bowes developer account

Postage comes from Pitney Bowes. The Worker signs in to Pitney Bowes with
a developer API key and secret, and each store's labels are paid from
that store owner's own postage account under your developer account.

1. Make a Pitney Bowes developer account and note your developer ID, API
   key and API secret. Make one account (or one set of keys) per
   environment below and never mix them:

   | Environment | `PB_ENVIRONMENT` | Where Ship sends calls |
   | --- | --- | --- |
   | Sandbox (practice, free, not real postage) | `sandbox` | Pitney Bowes sandbox; TEST orders get sandbox labels |
   | Production (real postage) | `production` | Turned off in this version: Ship makes no live Pitney Bowes calls yet, so set this only to keep a production Worker ready, and expect practice/no labels until live postage ships |

   Start with the sandbox. Run production later as a second Worker with
   its own settings file and its own secrets, so practice and real
   postage never share keys.

2. Set the plain variables in `wrangler.self-hosted.jsonc` (never in the
   dashboard): `PB_ENVIRONMENT=sandbox`, and `PB_DEVELOPER_ID` set to your
   developer ID so store owners can sign up for and connect their
   postage accounts from Ship's Settings page.

3. Give the Worker your keys, one command each, typing each value when
   asked:

```sh
npx wrangler secret put PB_API_KEY --name my-ship --config wrangler.self-hosted.jsonc
npx wrangler secret put PB_API_SECRET --name my-ship --config wrangler.self-hosted.jsonc
npx wrangler secret put PB_SHIPPER_ID --name my-ship --config wrangler.self-hosted.jsonc
```

`PB_SHIPPER_ID` is the sandbox test merchant (Shipper ID) Pitney Bowes
gives your sandbox developer account; it pays for TEST orders' sandbox
labels. Real orders always pay from the store owner's connected account,
never from this one. Until all three secrets and `PB_ENVIRONMENT=sandbox`
are set, Ship refuses Pitney Bowes labels and TEST orders get practice
labels instead — nothing is charged by accident.

## 6. Let Pitney Bowes send tracking updates (optional)

Pitney Bowes can tell Ship where each live parcel is. Skip this until you
buy real postage: sandbox labels never get tracking updates.

1. Choose a username and a long random password, keep them in your
   password manager, and set them as secrets:

```sh
npx wrangler secret put PB_TRACKING_USER --name my-ship --config wrangler.self-hosted.jsonc
npx wrangler secret put PB_TRACKING_PASSWORD --name my-ship --config wrangler.self-hosted.jsonc
```

2. Ask Pitney Bowes developer support to turn on tracking event
   notifications (the Tracking Webhook) for your developer account, for
   every merchant under it, with these details:

   - **Webhook URL:** `https://ship.example.com/v1/tracking/pitney`
     (your Ship domain, then that exact path)
   - **Authentication:** HTTP Basic, with the username and password above

Until both secrets are set, that address answers 503; with the wrong
username or password it answers 401. See
[`docs/pitney-tracking-webhook.md`](pitney-tracking-webhook.md) for the
message the hosted service sends Pitney Bowes.

## 7. The shipped email (optional)

When an order is completed, Ship can email the shopper that it shipped.
To turn that on, set `SHIP_EMAIL_FROM` in `wrangler.self-hosted.jsonc`
(never in the dashboard) to a sender address on your domain
(such as `orders@example.com`), keep the `EMAIL` sending entry already in
the example settings file, and set up sending for that domain with
Cloudflare Email Service. Until the variable is set, no email is sent
and orders are unaffected.

## 8. Deploy to your account and check

```sh
npx wrangler deploy --config wrangler.self-hosted.jsonc --name my-ship
```

There is deliberately no `--keep-vars` here: plain variables are owned by
`wrangler.self-hosted.jsonc`, and the dashboard is for secrets only, so the
file keeps every plain variable the Worker needs and nothing is lost.

Then check, in this order:

1. Open `https://ship.example.com/` in a browser. It answers with the
   plain line `DinkusKit Ship service`.
2. Open `https://ship.example.com/stores/{site_id}/orders` for a store
   your sign-in service knows. Ship sends you to **your** sign-in
   service (the `ACCOUNT_URL` address), and after you sign in there you
   land back on the orders page.
3. Add your ship-from address and a box size under Settings, connect a
   sandbox postage account if `PB_DEVELOPER_ID` is set, and buy a label
   for a TEST order. On the sandbox it makes a free sandbox label and
   nothing is charged.

If a page says "not configured", check the exact values of `ACCOUNT_URL`
(starts with `https://`, origin only), `ACCOUNT_AUDIENCE`, and
`SHIP_SESSION_SECRET` before changing other things: Ship chooses to
answer 503 rather than run with sign-in settings it cannot trust.

## What stays the same

- Hosted Ship does not change: ship.dinkuskit.com keeps `ACCOUNT_URL`
  unset and uses the hosted sign-in service and developer account.
- Secrets only ever go to Cloudflare with `wrangler secret put`. They do
  not belong in `wrangler.self-hosted.jsonc`, in this repository, or in
  chat messages.
- Updates are yours to apply: pull a newer version of this repository,
  run the checks in step 1 again, then deploy as in step 8. Your plain
  variables (from `wrangler.self-hosted.jsonc`), secrets and stored orders
  stay on your account between deploys.
