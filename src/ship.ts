import type { PluginContext } from "emdash/plugin";

/**
 * The plugin's side of the Ship contract (docs/contracts/ship-plugin-v1.md).
 * The store key goes only to DinkusKit.com's fixed store-passes address, never to
 * Ship or anywhere named in settings (ship-registry-plugin-001, store-key rules). A store that
 * runs its own Ship names that service's address in settings (ship#74); only the pass goes there.
 * The key is traded for a 5-minute pass for one scope (ship:admin for the pages, ship:orders for the handoff), which is kept in the plugin's KV and
 * reused by later clicks for up to a minute after it was traded, so a burst of clicks shares
 * one trade and a key replaced or a Ship turned off at DinkusKit.com stops clicks within a minute.
 */
export const STORE_PASSES_URL = "https://dinkuskit.com/api/store-passes";
export const ISSUER = "https://dinkuskit.com/account";
export const SHIP_ORIGIN = "https://ship.dinkuskit.com";
/**
 * The address of the store's own Ship service. Only a store that mounts this package itself declares this
 * setting (docs/self-hosting.md): the Registry listing does not, and its signed hosts allow no other Ship.
 */
export const SHIP_ORIGIN_SETTING = "serviceOrigin";
export const AUDIENCE = "dinkus-ship";
export const SCOPE = "ship:admin";
/** The scope the store's own handoff uses (src/sync.ts); hosted Ship refuses it on the admin routes and `ship:admin` on the handoff's. */
export const ORDERS_SCOPE = "ship:orders";
export type Scope = typeof SCOPE | typeof ORDERS_SCOPE;
/** Ship's biggest answer is one order with its 500 lines and label history, far below this; the list is bounded rows. */
const MAX_ANSWER_BYTES = 1024 * 1024;
/** A kept pass is reused only for this long after DinkusKit.com issued it, so a revoked key stops clicks within a minute. */
export const PASS_REUSE_SECONDS = 60;
/** A kept pass is reused only while it has at least this long left, so a call never starts on a pass about to expire. */
const PASS_REUSE_MARGIN_SECONDS = 30;
/** Where this store's pass is kept between calls (the plugin's own KV, `cache:` namespace), one place per scope. */
export const passCacheKey = (siteId: string, scope: Scope = SCOPE) => `cache:pass:${siteId}${scope === SCOPE ? "" : ":orders"}`;
/** What is kept: the pass and a fingerprint of the key it was traded with, never the key itself. */
interface KeptPass { token: string; key: string }
/** What a credential resolves to: the pass, and whether it was kept in the KV rather than freshly traded. */
type Credential = { token: string; kept: boolean };

/** A one-way fingerprint of the store key, so a kept pass is reused only while the plugin still has the same key. */
export async function keyFingerprint(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export type ServiceCode = "GA" | "PM" | "EM";
/** Where the carrier says a live label is; sandbox and practice labels never move. */
export interface Delivery { state: "in_transit" | "out_for_delivery" | "delivered" | "problem"; at: string; note: string | null }
export interface Box { boxId: string; name: string; lengthIn: number; widthIn: number; heightIn: number; weightOz: number }
export interface Label {
  labelId: string; orderId: string; version: number; test: boolean; service: ServiceCode; box: Box; weightOz: number;
  /** `cancel_pending`: Ship asked Pitney Bowes to void the label and got no confirmed answer (ship#119); its tracking is held back from Commerce. */
  carrier: string; tracking: string; status: "bought" | "cancelled" | "cancel_pending"; createdAt: string; cancelledAt: string | null;
  practice: boolean; priceCents: number | null; refund: string | null;
  delivery?: Delivery | null;
}
export interface ShipOrder {
  orderId: string; number: number | null; version: number; status: "processing" | "completed"; test: boolean;
  shipTo: { name: string; lines: string[]; city: string; region: string; postalCode: string };
  addressProblem: string | null;
  /** options: the shopper's choices, such as "Size: M"; null or missing for a product without options or an older Ship. */
  lines: { name: string; options?: string | null; quantity: number; weightOz: number | null }[];
  itemsWeightOz: number;
  label: Label | null;
  labels: Label[];
}
/** One row of the Shipping list: short on purpose, the items and labels come with the one order. */
export interface ShipOrderRow {
  orderId: string; number: number | null; version: number; status: "processing" | "completed"; test: boolean;
  shipTo: ShipOrder["shipTo"];
  addressProblem: string | null;
  items: string;
  itemCount: number;
  labelStatus: "bought" | "cancelled" | "cancel_pending" | null;
  delivery?: Delivery | null;
}
export interface ShipSettings { shipFrom: boolean; boxes: Box[]; postageConnected: boolean; testSandbox: boolean }
export type Prices = Partial<Record<ServiceCode, number | null>>;
/** The return address printed on every label. */
export interface ShipFrom { name: string; company?: string; line1: string; line2?: string; city: string; region: string; postalCode: string }
/**
 * Ship's settings as the Shipping settings page shows them (ship-settings-in-admin-129): what Ship's own
 * Settings page shows, less the Pitney Bowes Shipper ID and who connected it.
 */
export interface ShipSettingsPage {
  shipFrom: ShipFrom | null; boxes: Box[]; replyTo: string | null; storeName: string | null;
  postageConnected: boolean; testSandbox: boolean;
  postageAccount: { company: string | null; email: string | null; accountEnding: string | null; connectedAt: string } | null;
  /** Pitney Bowes' sign-up page with this store's details filled in; null while Ship cannot connect owners' accounts. */
  signupUrl: string | null;
}
/** One form on the Shipping settings page and the hosted Ship route it saves to. */
export type SettingsForm = "ship-from" | "reply-to" | "boxes" | "postage";
/** A row of the store's label history: a label with its order's number. */
export type HistoryLabel = Label & { number: number | null };
/** Fifty labels, newest first; `next` asks for the fifty after them. */
export interface LabelHistory { labels: HistoryLabel[]; next: string | null }
export interface LabelRequest { version: number; boxId: string; weightOz: number; service?: ServiceCode; kind?: "practice" | "sandbox"; intent?: "buy"; buyAgain?: string; retryTransactionId?: string; by?: string }

/** A refusal with a message the page can show as it is. */
export class ShipError extends Error {
  constructor(readonly code: string, message: string, readonly status = 0, readonly retryTransactionId?: string) {
    super(message);
    this.name = "ShipError";
  }
}

/**
 * Where this store's Ship is: hosted Ship unless the store names its own. A name that is not a bare https
 * address is refused rather than ignored, so orders never go to hosted Ship by a typing mistake.
 */
export async function shipOrigin(ctx: PluginContext): Promise<string> {
  const named = await ctx.settings.get<unknown>(SHIP_ORIGIN_SETTING);
  if (named === null || named === undefined || named === "") return SHIP_ORIGIN;
  if (typeof named === "string" && URL.canParse(named)) {
    const url = new URL(named);
    if (url.protocol === "https:" && url.href === `${url.origin}/`) return url.origin;
  }
  throw new ShipError("SERVICE_ADDRESS", "The Ship service address in this plugin's settings must be a plain https address, such as https://ship.example.com. An Administrator can correct it there.");
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length > MAX_ANSWER_BYTES) throw new ShipError("ANSWER", "Ship sent an answer too large to read.");
  try {
    return JSON.parse(text);
  } catch {
    throw new ShipError("ANSWER", `Ship answered ${response.status} without a readable body.`, response.status);
  }
}

function jwtPart(encoded: string): Record<string, unknown> | null {
  try {
    const binary = atob(encoded.replaceAll("-", "+").replaceAll("_", "/"));
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0))));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * A pass is used only when it is plainly DinkusKit.com's pass for this store, this scope and Ship.
 * With `reuse`, a kept pass is admitted only while it is under PASS_REUSE_SECONDS old and has
 * PASS_REUSE_MARGIN_SECONDS left, so a revoked key stops clicks within a minute.
 */
export function admitPass(token: unknown, siteId: string, reuse = false, scope: Scope = SCOPE): string {
  const parts = typeof token === "string" && token.length <= 16384 ? token.split(".") : [];
  const payload = parts.length === 3 && parts.every(part => /^[A-Za-z0-9_-]+$/.test(part)) ? jwtPart(parts[1]!) : null;
  const now = Math.floor(Date.now() / 1000);
  if (!payload || payload.iss !== ISSUER || !(payload.aud === AUDIENCE || Array.isArray(payload.aud) && payload.aud.includes(AUDIENCE)) ||
      payload.site_id !== siteId || typeof payload.scope !== "string" || !payload.scope.split(" ").includes(scope) ||
      !Number.isSafeInteger(payload.exp) || (payload.exp as number) <= now + (reuse ? PASS_REUSE_MARGIN_SECONDS : 0) ||
      reuse && (!Number.isSafeInteger(payload.iat) || now >= (payload.iat as number) + PASS_REUSE_SECONDS)) {
    throw new ShipError("PASS", "DinkusKit.com sent a pass Ship cannot use. Try again in a moment.");
  }
  return token as string;
}

const PASS_REFUSALS: Record<string, string> = {
  invalid_store_key: "DinkusKit.com no longer knows this plugin's store key. An Administrator presses Connect again.",
  site_mismatch: "This plugin's store key belongs to another store. An Administrator presses Connect again.",
  // Connecting turns Ship on (store-connect-ship-on-at-setup-126); a store connected before that presses Connect again once.
  service_not_enabled: "Ship is off for this store at DinkusKit.com. An Administrator presses Connect again on this page to turn it on.",
  service_cut_off: "DinkusKit.com has cut Ship off for this store. Contact DinkusKit.",
  store_suspended: "This store is suspended at DinkusKit.com.",
  scope_not_allowed: "DinkusKit.com does not let this plugin's store key do that yet.",
  rate_limited: "DinkusKit.com is busy with this store's passes. Try again in a minute.",
};

/** A JSON POST to DinkusKit.com: never cached, never redirected, and signed with `bearer` when the call has one. */
export const jsonPost = (body: unknown, bearer?: string): RequestInit => ({
  method: "POST", cache: "no-store", redirect: "error",
  headers: { accept: "application/json", "content-type": "application/json", ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }) },
  body: JSON.stringify(body),
});

/** What a caught value says, for the log. */
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Trades the store key for a fresh pass for one scope at DinkusKit.com's one fixed address. */
export async function tradeStoreKey(ctx: PluginContext, siteId: string, key: string, scope: Scope = SCOPE): Promise<string> {
  if (!ctx.http) throw new ShipError("NETWORK", "This plugin was installed without network access, so it cannot reach DinkusKit.com.");
  let response: Response;
  try {
    response = await ctx.http.fetch(STORE_PASSES_URL, jsonPost({ site_id: siteId, scope, audience: AUDIENCE }, key));
  } catch {
    throw new ShipError("NETWORK", "DinkusKit.com could not be reached. Try again in a moment.");
  }
  const body = await readJson(response);
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  if (!response.ok) {
    const reason = typeof error === "string" ? PASS_REFUSALS[error] : undefined;
    throw new ShipError(error === "invalid_store_key" || error === "site_mismatch" || error === "service_not_enabled" ? "RECONNECT" : "PASS", reason ?? `DinkusKit.com refused to sign a pass (${response.status}). Try again in a moment.`, response.status);
  }
  return admitPass((body as { access_token?: unknown } | null)?.access_token, siteId, false, scope);
}

/** Links to Ship's own pages for one store. */
export interface ShipPages { orders: string; order(orderId: string): string; settings: string }
export interface Ship {
  pages: ShipPages | null;
  orders(): Promise<ShipList>;
  order(orderId: string): Promise<{ order: ShipOrder; settings: ShipSettings }>;
  prices(orderId: string, request: LabelRequest): Promise<Prices>;
  buy(orderId: string, request: LabelRequest): Promise<Label>;
  cancel(labelId: string): Promise<{ labelId: string; refund: string | null }>;
  printLink(labelId: string): Promise<{ url: string; expiresAt: string }>;
  settings(): Promise<ShipSettingsPage>;
  saveSettings(form: SettingsForm, values: Record<string, string>): Promise<ShipSettingsPage>;
  removeBox(boxId: string): Promise<ShipSettingsPage>;
  disconnectPostage(): Promise<ShipSettingsPage>;
  labels(before: string | null): Promise<LabelHistory>;
}

/** The Shipping page's rows, plus the order Ship's own page just forwarded here, consumed on read. */
export interface ShipList { orders: ShipOrderRow[]; settings: ShipSettings; open: string | null }

/** The header that tells hosted Ship where this store's Shipping page lives, so its own order page can forward here. */
export const ADMIN_PAGE_HEADER = "x-ship-admin-page";
/** The header that tells hosted Ship which store admin this page load is for, so a forwarded order opens for that person alone. */
export const ADMIN_USER_HEADER = "x-ship-admin-user";

/** The admin's email as EmDash attests it, lower-cased for Ship; null when EmDash gave none Ship could use. */
export function adminUserFrom(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const value = email.trim().toLowerCase();
  return value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value) ? value : null;
}

/**
 * This store's Shipping page, derived from the admin API URL EmDash called us on
 * (https://store/_emdash/api/plugins/<id>/admin): the same origin, the admin SPA's plugin page path.
 */
export function adminPageFrom(requestUrl: string | undefined): string | null {
  if (!requestUrl) return null;
  try {
    const url = new URL(requestUrl);
    const found = /^\/_emdash\/api\/plugins\/([A-Za-z0-9_-]{1,64})\/admin$/.exec(url.pathname);
    if (url.protocol !== "https:" || !found) return null;
    return `${url.origin}/_emdash/admin/plugins/${found[1]}/shipping`;
  } catch {
    return null;
  }
}

/**
 * Pass trades in flight in this process, keyed by the cache slot and the fingerprint of the key traded
 * with. Separate page loads start separate `ship` hosts that share only the KV; without this, page loads
 * at once would each miss the KV and trade the key twice. Entries live only while a trade is in flight,
 * so nothing stale is ever shared and nothing crosses stores or keys. Which Ship the pass is for does not
 * matter here: the trade is the same, at this module's own constant address.
 */
const flights = new Map<string, Promise<Credential>>();

/** One call to the store's Ship: the parsed answer, or a ShipError with Ship's code and status. */
export type HostedCall = (method: "GET" | "POST", path: string, body?: unknown) => Promise<unknown>;

/**
 * Calls to Ship at `origin` (shipOrigin) for this store under one scope. A pass kept in the plugin's KV is reused while it is under a minute
 * old and was traded with the key now in the settings; otherwise the key is traded for a fresh one,
 * which is kept for the next click. A kept pass Ship no longer accepts (401) is dropped and the
 * call retried once on a fresh pass.
 */
export function hostedShip(ctx: PluginContext, origin: string, siteId: string, key: string, scope: Scope, headers: Record<string, string> = {}): HostedCall {
  const cacheKey = passCacheKey(siteId, scope);
  let pass: Promise<Credential> | undefined;
  // The KV is a convenience: a click never fails because the pass could not be kept or read.
  const fresh = async (): Promise<Credential> => {
    const token = await tradeStoreKey(ctx, siteId, key, scope);
    try {
      await ctx.kv?.set(cacheKey, { token, key: await keyFingerprint(key) } satisfies KeptPass);
    } catch { /* traded per click until the KV answers */ }
    return { token, kept: false };
  };
  const dropKeptPass = async (rejectedToken: string): Promise<void> => {
    try {
      if (typeof ctx.kv?.getVersioned === "function" && typeof ctx.kv?.compareAndDelete === "function") {
        const stored = await ctx.kv.getVersioned<Partial<KeptPass> | null>(cacheKey);
        if (stored?.value?.token === rejectedToken) await ctx.kv.compareAndDelete(cacheKey, stored.revision);
      }
    } catch { /* the KV is a convenience: a retry never fails because the cache could not be read or dropped */ }
  };
  const kept = async (): Promise<Credential> => {
    try {
      const stored = await ctx.kv?.get<Partial<KeptPass> | null>(cacheKey);
      if (stored?.key !== await keyFingerprint(key)) throw new ShipError("PASS", "kept for another key");
      return { token: admitPass(stored.token, siteId, true, scope), kept: true };
    } catch {
      return fresh();
    }
  };
  // A cached credential is handed out only while it is inside the reuse window, a rejected trade is
  // dropped so the next call can retry, and the promise that supplied it is returned with it.
  async function resolveCredential(current: Promise<Credential>): Promise<{ used: Promise<Credential>; value: Credential }> {
    let value: Credential;
    try {
      value = await current;
    } catch (error) {
      if (pass === current) pass = undefined;
      throw error;
    }
    try {
      // The handoff trades at most once per call, whatever the pass says of its age: it has 30 sandbox calls and 20 seconds.
      admitPass(value.token, siteId, value.kept || scope === SCOPE, scope);
      return { used: current, value };
    } catch {
      if (pass === current) pass = fresh();
      const used = pass ?? (pass = fresh());
      try {
        return { used, value: await used };
      } catch (error) {
        if (pass === used) pass = undefined;
        throw error;
      }
    }
  }
  async function credential(): Promise<{ used: Promise<Credential>; value: Credential }> {
    if (pass) return resolveCredential(pass);
    // The handoff gives up after its deadline, so it never leaves a stalled trade behind for the next minute's call to wait on.
    if (scope !== SCOPE) return resolveCredential(pass = kept());
    // Page loads at once share the one in-flight trade for this store and key, in this process.
    const flightKey = `${cacheKey}:${await keyFingerprint(key)}`;
    let flight = flights.get(flightKey);
    if (!flight) {
      flight = kept();
      flights.set(flightKey, flight);
      const done = () => { if (flights.get(flightKey) === flight) flights.delete(flightKey); };
      flight.then(done, done);
    }
    if (!pass) pass = flight;
    return resolveCredential(flight);
  }
  async function call(method: "GET" | "POST", path: string, body?: unknown, retried = false): Promise<unknown> {
    const { used, value: { token, kept: reused } } = await credential();
    admitPass(token, siteId, false, scope);
    let response: Response;
    try {
      response = await ctx.http!.fetch(`${origin}${path}`, {
        method, cache: "no-store", redirect: "error",
        headers: {
          accept: "application/json", authorization: `Bearer ${token}`, ...headers,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ShipError("NETWORK", "Ship could not be reached. Try again in a moment, or open Ship's own page.");
    }
    // The status counts however the body reads: a 401 drops only the exact rejected pass from the KV
    // (atomically via revision check when available, so a delayed 401 never wipes a newer pass) and,
    // when the call used a kept pass, retries once on a fresh one.
    if (response.status === 401) {
      await dropKeptPass(token);
      if (reused && !retried) {
        if (pass === used) pass = fresh();
        return call(method, path, body, true);
      }
      if (pass === used) pass = undefined;
    }
    const answer = await readJson(response);
    if (response.ok) return answer;
    const error = typeof answer === "object" && answer !== null ? (answer as { error?: { code?: unknown; message?: unknown; retryTransactionId?: unknown } }).error : undefined;
    const code = typeof error?.code === "string" ? error.code : "SHIP", message = typeof error?.message === "string" ? error.message : `Ship answered ${response.status}.`;
    const retry = error?.retryTransactionId;
    throw new ShipError(code, code === "INTERNAL" ? "Ship could not finish that. Try again." : message, response.status,
      (code === "CHECK_PITNEY_BOWES" || code === "LAST_LABEL_UNVERIFIED") && typeof retry === "string" && /^shp[a-z0-9]{22}$/.test(retry) ? retry : undefined);
  }
  return call;
}

/** Ship at `origin` (shipOrigin) for the store admin's pages (scope `ship:admin`). */
export function ship(ctx: PluginContext, origin: string, siteId: string, key: string, adminPage: string | null = null, adminUser: string | null = null): Ship {
  const call = hostedShip(ctx, origin, siteId, key, SCOPE, {
    ...(adminPage === null ? {} : { [ADMIN_PAGE_HEADER]: adminPage }),
    ...(adminUser === null ? {} : { [ADMIN_USER_HEADER]: adminUser }),
  });
  const segment = (id: string) => encodeURIComponent(id);
  return {
    pages: shipPages(origin, siteId),
    orders: async () => {
      const list = (await call("GET", "/v1/admin/orders")) as { orders: ShipOrderRow[]; settings: ShipSettings; open?: unknown };
      return { orders: list.orders, settings: list.settings, open: typeof list.open === "string" && list.open ? list.open : null };
    },
    order: id => call("GET", `/v1/admin/orders/${segment(id)}`) as Promise<{ order: ShipOrder; settings: ShipSettings }>,
    prices: async (id, request) => ((await call("POST", `/v1/admin/orders/${segment(id)}/prices`, request)) as { prices: Prices }).prices,
    buy: async (id, request) => ((await call("POST", `/v1/admin/orders/${segment(id)}/labels`, request)) as { label: Label }).label,
    cancel: id => call("POST", `/v1/admin/labels/${segment(id)}/cancel`) as Promise<{ labelId: string; refund: string | null }>,
    printLink: id => call("POST", `/v1/admin/labels/${segment(id)}/print-link`) as Promise<{ url: string; expiresAt: string }>,
    settings: async () => ((await call("GET", "/v1/admin/settings")) as { settings: ShipSettingsPage }).settings,
    saveSettings: async (form, values) => ((await call("POST", `/v1/admin/settings/${form}`, values)) as { settings: ShipSettingsPage }).settings,
    removeBox: async id => ((await call("POST", `/v1/admin/settings/boxes/${segment(id)}/remove`)) as { settings: ShipSettingsPage }).settings,
    disconnectPostage: async () => ((await call("POST", "/v1/admin/settings/postage/disconnect")) as { settings: ShipSettingsPage }).settings,
    labels: before => call("GET", `/v1/admin/labels${before === null ? "" : `?before=${encodeURIComponent(before)}`}`) as Promise<LabelHistory>,
  };
}

/**
 * Ship's own pages for this store: the full path and the fallback. An order link asks for the
 * full version (?view=full), since Ship otherwise forwards that page back to the Shipping page
 * once this plugin has called it. Null for a store's own Ship: DinkusKit.com signs owners in to
 * hosted Ship's pages only, so there the store admin's pages are the only ones and nothing links out.
 */
export function shipPages(origin: string, siteId: string): ShipPages | null {
  if (origin !== SHIP_ORIGIN) return null;
  const store = `${SHIP_ORIGIN}/stores/${encodeURIComponent(siteId)}`;
  return { orders: `${store}/orders`, order: orderId => `${store}/orders/${encodeURIComponent(orderId)}?view=full`, settings: `${store}/settings` };
}
