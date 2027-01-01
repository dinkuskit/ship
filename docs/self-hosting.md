# Run Ship on your own Cloudflare account

> **Only for plugin 0.5.0 and older.** Since then the plugin calls Pitney Bowes itself
> with the store's own keys and never calls hosted Ship ([guide](guide.md)). A newer plugin does not read `serviceOrigin`: mount `@dinkuskit/ship@0.5.0` to follow these steps.

Every store uses hosted Ship at `ship.dinkuskit.com` unless its developer does the
steps below. They put the same service (`service/`) on your Cloudflare account and
point your store's Ship plugin at it. Your orders, addresses and labels then live in
your account, and labels are bought with your own Pitney Bowes developer keys.

There is one Ship plugin and one Registry listing. A self-hosted store mounts that
same plugin from npm in its own code, because a Registry install cannot call another
address: EmDash enforces the hosts signed into the listing (`dinkuskit.com` and
`ship.dinkuskit.com`), and the listing has no address setting.

**What stays with DinkusKit.com:** Connect, the store key and the five-minute passes.
Your service checks each pass against DinkusKit.com's public keys. It never receives
the store key.

**Status:** the automated tests run this setup end to end on local stand-ins
(`tests/handoff/self-host.test.mjs`). It has not yet been deployed to a real Cloudflare
account or bought a Pitney Bowes sandbox label there
([ship#74](https://github.com/dinkuskit/ship/issues/74)).

## Before you start

You need:

- a Cloudflare account with a domain on it, for a hostname such as `ship.example.com`;
- Node 24 and a checkout of this repository at the tag of the plugin version you mount;
- a store you build and deploy yourself, with `@dinkuskit/ship` from npm. The version must
  have the `serviceOrigin` setting: see [CHANGELOG.md](../CHANGELOG.md). `0.4.0` and
  `0.5.0-beta.1` do not have it;
- for Pitney Bowes sandbox labels, a Pitney Bowes developer account. Without one you can
  still make practice labels for TEST orders.

Moving an existing store does not move its orders, labels, box sizes or ship-from
address, which stay at hosted Ship. Buy and settle the labels you are waiting for first.
Commerce does not offer an order again once a Ship has taken it, unless the order changes.

## 1. Deploy the service

In `service/wrangler.self-host.jsonc`, change the two lines marked `CHANGE`:

- `routes`: your hostname. Cloudflare makes its DNS record and certificate. The hostname
  must not already have a CNAME record.
- `SHIP_STORE_IDS`: your DinkusKit Store ID, or several separated by commas. DinkusKit.com
  signs passes for every connected store, so this list is what keeps other stores out. While
  it is unset or empty the service fails closed and refuses every store. If you do not know
  your Store ID, leave it empty: the Shipments page names it in step 3.

Then, from `service/`:

```sh
npm ci --ignore-scripts
npm run build:self-host    # a dry run: builds and checks the config, deploys nothing
npx wrangler login
npx wrangler deploy --config wrangler.self-host.jsonc
```

The first deploy also creates the storage (two SQLite Durable Object classes) and the
daily tracking check. `https://ship.example.com/` should now answer `DinkusKit Ship service`.

## 2. Set the secrets

Set each one with `npx wrangler secret put <NAME> --config wrangler.self-host.jsonc`.
Never write them in the config file.

| Secret | Needed for | Value |
| --- | --- | --- |
| `SHIP_SESSION_SECRET` | Print label | 32 or more random characters, such as from `openssl rand -hex 32` |
| `PB_API_KEY`, `PB_API_SECRET` | Pitney Bowes sandbox labels | Your Pitney Bowes developer sandbox keys |
| `PB_SHIPPER_ID` | Pitney Bowes sandbox labels for TEST orders | Your sandbox test merchant's Shipper ID |
| `PB_TRACKING_USER`, `PB_TRACKING_PASSWORD` | Tracking updates | A username and password you choose for Pitney Bowes to send |

To connect a postage account for real orders in Shipping settings, also add
`"PB_DEVELOPER_ID"`, your Pitney Bowes developer id, to `vars` and deploy again. Ship uses
only the Pitney Bowes sandbox today, so no label is postage you can mail with.

The tracking webhook to give Pitney Bowes is
`https://ship.example.com/v1/tracking/pitney`
([how it is set up](pitney-tracking-webhook.md)). Only live labels have tracking, so
nothing arrives while Ship is on the sandbox.

## 3. Mount the plugin with your address

If Ship is installed from the Registry, uninstall it first, so the store does not have
two copies under one id. Then in the store's `astro.config.mjs`:

```js
import ship from "@dinkuskit/ship";

const shipAddress = "https://ship.example.com";

emdash({
  // ...
  sandboxed: [{
    ...ship,
    // Ship's Registry id: DinkusKit.com's Connect and the store's order handoff look for it.
    id: "r_ehdlg5cxkb3ffqvr",
    // Leave ship.dinkuskit.com out, so nothing can reach hosted Ship by mistake.
    allowedHosts: ["dinkuskit.com", new URL(shipAddress).hostname],
    settingsSchema: {
      ...ship.settingsSchema,
      serviceOrigin: { type: "url", label: "Ship service address", default: shipAddress },
    },
  }],
});
```

Deploy the store. Then an Administrator:

1. opens the Ship plugin's settings in EmDash and presses **Save** once with the address
   filled in. EmDash shows the default but the plugin only sees a saved value. Until then
   the Shipments page says Ship could not be reached, and no order leaves the store;
2. opens **Store > Shipments** and presses **Connect**, or **Finish setup** if offered;
3. if the page says the service does not serve the store, copies the store id it names. Add
   that id to `SHIP_STORE_IDS`, deploy the service again and press **Try again**;
4. sets the ship-from address and a box size in **Store > Shipping settings**.

The address must be a plain `https://` address with no path. Anything else stops Ship
with a message rather than falling back to hosted Ship.

## 4. Check it

1. Place a TEST order and wait a minute or two for it to appear on the Shipments page.
2. Open it and make a practice label, or a Pitney Bowes sandbox label once the keys are set.
3. Press **Print label**: the PDF opens from your own hostname.
4. Within a few minutes Commerce marks the order Completed with the tracking number.

| What you see | Cause |
| --- | --- |
| Ship could not be reached | The address is not saved, is not in `allowedHosts`, or the service is not deployed |
| This Ship service does not serve store … | That Store ID is not in `SHIP_STORE_IDS` |
| Print label is missing after a buy | `SHIP_SESSION_SECRET` is not set |

## Managing the store allowlist and troubleshooting

`SHIP_STORE_IDS` in `service/wrangler.self-host.jsonc` is the whole list. A change takes
effect when you deploy the service again. To serve no store, leave the value empty or
unset—Ship fails closed when `SHIP_STORE_IDS` is empty or missing. Only an exact `"*"`
serves every connected store (and `"*"` entries mixed into a comma-separated list, such as
`"*,store-a"`, are ignored).

**When you remove a store:**

- Its calls get `403 STORE_NOT_SERVED`, and its Shipments page names the store id that is
  not served. Orders it has not handed over stay in the store and are offered again later.
- Print links already open or copied show a `403` page with the same message.
- Downloads of label PDFs that Pitney Bowes could not hand over at purchase stop. Their
  rows in `label_pdf_work` are kept, also when the Worker restarts or the store's Durable
  Object hibernates.
- Nothing is deleted: its orders, labels and settings stay in your account.

**When you add it back:**

- Its calls and print links work again. A print link lasts five minutes, so press
  **Print label** for a new one if it has expired.
- A queued PDF download whose next try is still ahead runs on time. One that came due while
  the store was removed is still queued, but adding the store back does not start it by
  itself. Press **Print label** on that order: Ship fetches the PDF then and clears the
  queued row.

**When the `serviceOrigin` address is wrong**, no order leaves the store. The store's log has
a `Ship order handoff` warning with the code shown here:

| Address | Shipments page | Log code | Fix |
| --- | --- | --- | --- |
| Not saved, or cleared | Ship could not be reached | `NETWORK` | Fill in the address in the plugin's EmDash settings and press **Save** |
| Not a plain `https://` address: `http://`, or with a path, query or sign-in details | Ship could not be used, with a message that the address must be a plain https address | `SERVICE_ADDRESS` | Correct it to the form `https://ship.example.com` and press **Save** |

A malformed address is refused before any call is made. A missing one is different: the
plugin then uses hosted Ship's address, and the `allowedHosts` in step 3 are what block the
call. Keep `ship.dinkuskit.com` out of that list, or an unsaved address sends orders to
hosted Ship.

## What a self-hosted Ship does not have

- **Ship's own pages.** DinkusKit.com signs owners in only for `ship.dinkuskit.com`, so
  use Shipments and Shipping settings in the store admin. The plugin leaves out its links
  to those pages, though a few messages still mention them. Any link that goes straight to
  `ship.dinkuskit.com`, such as an older Commerce's **Create shipping label**, opens hosted
  Ship, not yours.
- **Your own sign-in service.** The plugin gets its passes only from DinkusKit.com.
- **Ship's shipped email.** The Store emails plugin tells the shopper.
- **Live postage.** Hosted Ship does not have it yet either.

## Update or go back

To update, check out the new tag, keep your two config lines, and deploy the service
before the store. To go back to hosted Ship, remove the mount, install Ship from the
Registry and connect again. Labels made on your service stay there.
