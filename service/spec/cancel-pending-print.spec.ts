import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../src/worker";

// Printing while a cancellation is unconfirmed (ship#119): a print link issued while
// its label was bought must not keep opening the stored PDF once the label is
// cancel_pending. Covers the previously issued link, a fresh print-link request and
// Ship's own signed-in PDF route. And stored labels from before cancel_pending
// existed (origin/main: bought, cancelled) still load, print or refuse, cancel, and
// move through cancel_pending without a migration error.

const ORIGIN = "https://ship.example.invalid";
const PB = "https://shipping-api-sandbox.pitneybowes.com";
const LABEL_URL = "https://stg-labels-cls.gcs.pitneybowes.com/usps/sample/outbound/label/sample.pdf";
const PB_PRICES: Record<string, number> = { UGA: 5.1, PM: 9.35, EM: 31.2 };
let site: string;
let issuer: string;
let sessionKey: string;
let privateKey: CryptoKey;
let signingKey: CryptoKey;
let ownerClaims: Record<string, unknown>;
let tokenAnswer: (body: Record<string, string>) => Promise<Response>;
let refreshes: number;
let jwksUrl: string;
let pbCalls: { method: string; url: URL }[];
/** A test's answer to Pitney Bowes's cancel (DELETE), or null for the usual INITIATED. */
let pbCancel: (() => Response | Promise<Response>) | null;
/** A test's answer to the label PDF download, or null for the usual sandbox PDF. */
let pdfDownload: (() => Response | Promise<Response>) | null;

let prevStoreIds: string | undefined;

const configured = () => ({
  ...env, ACCOUNT_ISSUER: issuer, ACCOUNT_AUDIENCE: "dinkus-ship", ACCOUNT_JWKS_URL: jwksUrl,
  ACCOUNT_SIGNIN_URL: `${issuer}/ship-sign-in`, ACCOUNT_TOKEN_URL: `${issuer}/token`, SHIP_SESSION_SECRET: sessionKey,
  SHIP_STORE_IDS: "*",
}) as unknown as Env;

beforeEach(async () => {
  prevStoreIds = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = "*";
  site = `site-${crypto.randomUUID()}`;
  issuer = `https://accounts-${crypto.randomUUID()}.example.invalid`;
  jwksUrl = `${issuer}/jwks`;
  sessionKey = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const keys = await generateKeyPair("ES256");
  privateKey = keys.privateKey;
  signingKey = privateKey;
  ownerClaims = { site_id: site, scope: "ship:labels", uid: "user-1", email: "owner@example.test" };
  const jwk = { ...await exportJWK(keys.publicKey), kid: "synthetic", alg: "ES256", use: "sig" };
  refreshes = 0;
  pbCalls = [];
  pbCancel = null;
  pdfDownload = null;
  tokenAnswer = async () => Response.json({ access_token: await new SignJWT(ownerClaims).setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience("dinkus-ship").setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(signingKey), token_type: "Bearer", expires_in: 300, refresh_token: `refresh-${++refreshes}-${"r".repeat(40)}` });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const nativeRequest = new Request(input, init);
    const url = nativeRequest.url;
    if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${issuer}/token`) return tokenAnswer(JSON.parse(String(init?.body)) as Record<string, string>);
    if (url === LABEL_URL) return pdfDownload ? pdfDownload() : new Response("%PDF-1.4 sandbox label", { headers: { "content-type": "application/pdf" } });
    if (!url.startsWith(`${PB}/`)) throw new Error(`unexpected fetch ${url}`);
    const body = typeof init?.body === "string" && init.body.startsWith("{")
      ? JSON.parse(init.body) as { rates?: { serviceId: string }[] }
      : undefined;
    const path = new URL(url).pathname, method = init?.method ?? "GET";
    pbCalls.push({ method, url: new URL(url) });
    if (path === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", tokenType: "BearerToken", expiresIn: 36000 });
    if (path === "/shippingservices/v1/rates") {
      const rate = body?.rates?.[0];
      if (!rate) throw new Error("missing rate");
      return Response.json({ rates: [{ ...rate, totalCarrierCharge: PB_PRICES[rate.serviceId], currencyCode: "USD" }] });
    }
    if (path === "/shippingservices/v1/shipments" && method === "POST") {
      const rate = body?.rates?.[0];
      if (!rate) throw new Error("missing rate");
      return Response.json({
        shipmentId: "SANDBOX-SHIPMENT-A", parcelTrackingNumber: "SANDBOX-TRACKING-A",
        rates: [{ carrier: "USPS", serviceId: rate.serviceId, parcelType: "PKG", totalCarrierCharge: PB_PRICES[rate.serviceId], currencyCode: "USD" }],
        documents: [{ type: "SHIPPING_LABEL", contentType: "URL", fileFormat: "PDF", size: "DOC_8X11", contents: LABEL_URL }],
      });
    }
    if (method === "DELETE" && path.startsWith("/shippingservices/v1/shipments/")) return pbCancel ? pbCancel() : Response.json({ carrier: "USPS", status: "INITIATED", totalCarrierCharge: 9.35 });
    throw new Error(`unexpected Pitney Bowes call ${method} ${path}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevStoreIds === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStoreIds;
});

function cookies(response: Response): string {
  return response.headers.getSetCookie().map(value => value.split(";")[0]).filter(value => !value.endsWith("=")).join("; ");
}

async function request(method: string, path: string, options: { cookie?: string; form?: Record<string, string> } = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie) headers.cookie = options.cookie;
  if (options.form) headers["content-type"] = "application/x-www-form-urlencoded";
  if (method === "POST") headers.origin = ORIGIN;
  return worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers, redirect: "manual", ...(options.form ? { body: new URLSearchParams(options.form).toString() } : {}),
  }), configured());
}

async function signIn(path = `/stores/${site}/orders`) {
  const start = await request("GET", path);
  expect(start.status).toBe(303);
  const target = new URL(start.headers.get("location")!);
  const back = await request("GET", `/auth/callback?code=one-time&state=${target.searchParams.get("state")}`, { cookie: cookies(start) });
  return { back };
}

async function signedIn() {
  const { back } = await signIn();
  expect(back.status).toBe(303);
  return cookies(back);
}

async function sendOrder(overrides: Record<string, unknown> = {}) {
  const token = await new SignJWT({ site_id: site, scope: "ship:orders" }).setProtectedHeader({ alg: "ES256", kid: "synthetic" })
    .setIssuer(issuer).setAudience("dinkus-ship").setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const response = await worker.fetch(new Request(`${ORIGIN}/v1/orders`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      schema: "dinkuskit.commerce.ship-order/v1", orderId: "order:abc", number: 1001, version: 1, status: "processing", test: true,
      shipTo: { name: "Demo Shopper", line1: "1 Example Way", city: "Testville", region: "California", postalCode: "90000", country: "US" },
      email: "shopper@example.test", completed: null,
      lines: [{ catalogItemId: "item_demo", name: "Demo Mug", quantity: 2, weightOz: 12.5, unitPrice: { currency: "USD", minor: "1250" } }],
      ...overrides,
    }),
  }), configured());
  expect(response.status).toBe(200);
}

async function call(method: string, path: string, options: { body?: unknown; scope?: string } = {}) {
  const token = await new SignJWT({ site_id: site, scope: options.scope ?? "ship:admin" })
    .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience("dinkus-ship")
    .setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }), configured());
  const text = await response.text();
  return { status: response.status, text, json: JSON.parse(text) as Record<string, unknown> };
}

const shipStore = () => env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));

async function setUp(): Promise<string> {
  await shipStore().saveShipFrom({ name: "Demo Store", line1: "2 Warehouse Rd", city: "Shiptown", region: "ny", postalCode: "10001" });
  await shipStore().addBox({ name: "Small", lengthIn: "8", widthIn: "6", heightIn: "4", weightOz: "3" });
  const settings = await shipStore().getSettings();
  return settings.boxes[0]!.boxId;
}

async function buyLabel(boxId: string) {
  const bought = await call("POST", "/v1/admin/orders/order%3Aabc/labels", { body: { version: 1, boxId, weightOz: 28, service: "PM", intent: "buy", by: "staff@example.test" } });
  expect(bought.status).toBe(201);
  return (bought.json.label as Record<string, unknown>).labelId as string;
}

const openLink = (url: string) => worker.fetch(new Request(url), configured());

async function expectNoPdf(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("content-type")).toContain("text/html");
  const body = await response.text();
  expect(body).toContain("Cancellation not confirmed");
  expect(body).toContain("Check cancellation");
  expect(body).not.toContain("%PDF-");
  return body;
}

/** Pauses the real PDF download fetch until the test releases it, once every expected download has started. */
function pausePdfDownloads(expected: number, fail = false) {
  let entered = 0;
  let release: () => void = () => {};
  let markEntered: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const enteredAll = new Promise<void>(resolve => { markEntered = resolve; });
  pdfDownload = async () => {
    entered += 1;
    if (entered === expected) markEntered();
    await gate;
    if (fail) return new Response("gone", { status: 404 });
    return new Response("%PDF-1.4 sandbox label", { headers: { "content-type": "application/pdf" } });
  };
  return { enteredAll, release: () => release() };
}

async function storedLabel(labelId: string) {
  return runInDurableObject(shipStore(), async (_, state) => state.storage.sql.exec<{ status: string; pdf_len: number }>(
    "SELECT status, length(pdf) AS pdf_len FROM labels WHERE label_id = ?", labelId).toArray()[0]!);
}

/** Starts both PDF routes against an empty stored PDF, cancels while their download is paused, then releases it. */
async function cancelWhilePdfDownloads(uncertain: boolean, downloadFails = false) {
  await sendOrder();
  await setUp();
  const cookie = await signedIn();
  const labelId = await buyLabel((await shipStore().getSettings()).boxes[0]!.boxId);
  const url = (await call("POST", `/v1/admin/labels/${labelId}/print-link`)).json.url as string;
  // The purchase-time PDF download failed, so the stored PDF is empty and opening it retries the download.
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec("UPDATE labels SET pdf = X'' WHERE label_id = ?", labelId);
  });
  const paused = pausePdfDownloads(2, downloadFails);
  // Read each body as soon as its response lands: a body left unread across later store calls is refused by the test runtime.
  const capture = async (pending: Promise<Response>) => {
    const response = await pending;
    return { status: response.status, contentType: response.headers.get("content-type"), body: await response.text() };
  };
  const printPromise = capture(openLink(url));
  const signedPromise = capture(request("GET", `/stores/${site}/labels/${labelId}.pdf`, { cookie }));
  await Promise.race([
    paused.enteredAll,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("PDF downloads did not both start")), 10000)),
  ]);
  if (uncertain) pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  const cancel = await call("POST", `/v1/admin/labels/${labelId}/cancel`);
  paused.release();
  const [printResponse, signedResponse] = await Promise.all([printPromise, signedPromise]);
  return { labelId, cancel, printResponse, signedResponse };
}

test("a print link issued while its label was bought stops opening the PDF once its cancellation is unconfirmed", async () => {
  await sendOrder();
  await setUp();
  const cookie = await signedIn();
  const labelId = await buyLabel((await shipStore().getSettings()).boxes[0]!.boxId);

  const link = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
  expect(link.status).toBe(200);
  const url = (link.json.url as string);
  // The link works while the label is bought.
  const before = await openLink(url);
  expect(before.status).toBe(200);
  expect(before.headers.get("content-type")).toBe("application/pdf");
  expect(await before.text()).toBe("%PDF-1.4 sandbox label");
  const signedBefore = await request("GET", `/stores/${site}/labels/${labelId}.pdf`, { cookie });
  expect(signedBefore.status).toBe(200);
  expect(await signedBefore.text()).toBe("%PDF-1.4 sandbox label");

  // The merchant cancels; Pitney Bowes's reply is lost, so the label is cancel_pending.
  pbCancel = () => Response.json({ errors: [{ message: "temporarily unavailable" }] }, { status: 503 });
  const uncertain = await call("POST", `/v1/admin/labels/${labelId}/cancel`);
  expect(uncertain.status).toBe(503);
  expect((uncertain.json.error as Record<string, unknown>).code).toBe("CANCEL_UNCERTAIN");
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancel_pending" });

  // The previously issued public print link refuses without leaking the store's orderId; signed-in route keeps Back to the order.
  const publicPending = await openLink(url);
  expect(publicPending.status).toBe(503);
  expect(publicPending.headers.get("content-type")).toContain("text/html");
  const publicPendingHtml = await publicPending.text();
  expect(publicPendingHtml).toContain("Cancellation not confirmed");
  expect(publicPendingHtml).toContain("Check cancellation");
  expect(publicPendingHtml).not.toContain("%PDF-");
  expect(publicPendingHtml).not.toContain("order:abc");
  expect(publicPendingHtml).not.toContain("order%3Aabc");
  expect(publicPendingHtml).not.toContain("Back to the order");
  const refused = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
  expect(refused.status).toBe(503);
  expect(refused.json.error).toMatchObject({ code: "CANCEL_UNCERTAIN" });
  expect(String((refused.json.error as Record<string, unknown>).message)).toContain("Check cancellation");
  expect(refused.json.url).toBeUndefined();
  const signedAfter = await request("GET", `/stores/${site}/labels/${labelId}.pdf`, { cookie });
  expect(signedAfter.status).toBe(503);
  const signedPendingHtml = await signedAfter.text();
  expect(signedPendingHtml).toContain("Cancellation not confirmed");
  expect(signedPendingHtml).toContain("Back to the order");
  expect((await shipStore().labelPdf(labelId))).toBe("cancel_pending");

  // The tracking is still held back from Commerce while the cancellation is unconfirmed.
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
});

test("a cancelled label's previously issued print link and signed-in PDF route no longer serve the PDF", async () => {
  await sendOrder();
  await setUp();
  const cookie = await signedIn();
  const labelId = await buyLabel((await shipStore().getSettings()).boxes[0]!.boxId);
  const url = (await call("POST", `/v1/admin/labels/${labelId}/print-link`)).json.url as string;
  expect((await openLink(url)).status).toBe(200);

  expect((await call("POST", `/v1/admin/labels/${labelId}/cancel`)).status).toBe(200);
  expect((await shipStore().orderSummary("order:abc"))!.labels[0]).toMatchObject({ status: "cancelled" });

  const reopened = await openLink(url);
  expect(reopened.status).toBe(409);
  expect(reopened.headers.get("content-type")).toContain("text/html");
  const reopenedHtml = await reopened.text();
  expect(reopenedHtml).toContain("Label cancelled");
  expect(reopenedHtml).not.toContain("order:abc");
  expect(reopenedHtml).not.toContain("order%3Aabc");
  expect(reopenedHtml).not.toContain("Back to the order");
  const refused = await call("POST", `/v1/admin/labels/${labelId}/print-link`);
  expect(refused.status).toBe(409);
  expect(refused.json.error).toMatchObject({ code: "LABEL_CANCELLED" });
  expect(refused.json.url).toBeUndefined();
  const signedAfter = await request("GET", `/stores/${site}/labels/${labelId}.pdf`, { cookie });
  expect(signedAfter.status).toBe(409);
  const signedCancelledHtml = await signedAfter.text();
  expect(signedCancelledHtml).toContain("Label cancelled");
  expect(signedCancelledHtml).toContain("Back to the order");
  expect((await shipStore().labelPdf(labelId))).toBe("cancelled");
});

test("labels stored before cancel_pending existed still load, print or refuse, cancel, and move through cancel_pending without a migration error", async () => {
  await sendOrder();
  await sendOrder({ orderId: "order:def", number: 1002 });
  await sendOrder({ orderId: "order:ghi", number: 1003 });
  const box = JSON.stringify({ boxId: "box_old", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const at = "2026-10-01T00:00:00.000Z";
  const pdf = new TextEncoder().encode("%PDF-1.4 legacy label");
  await runInDurableObject(shipStore(), async (_, state) => {
    const sql = state.storage.sql;
    // Rows exactly as origin/main Ship stored them: bought and cancelled, no cancel_pending value anywhere below.
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
      VALUES ('label_legacy_bought', 'order:def', 1, 1, 'PM', ?, 28, 'USPS', 'LEGACY-BOUGHT', ?, 'bought', 'staff@example.test', ?, 935, 'SANDBOX-SHIPMENT-LEGACY', ?)`,
      box, pdf, at, LABEL_URL);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_legacy_bought', 'order:def', 1, 'USPS', 'LEGACY-BOUGHT', ?)", at);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, cancelled_at, price_cents, shipment_id, pdf_url)
      VALUES ('label_legacy_cancelled', 'order:abc', 1, 1, 'PM', ?, 28, 'USPS', 'LEGACY-CANCELLED', ?, 'cancelled', 'staff@example.test', ?, ?, 935, 'SANDBOX-SHIPMENT-OLD', ?)`,
      box, pdf, at, at, LABEL_URL);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at) VALUES ('lbl_legacy_cancelled', 'order:abc', 1, 'USPS', 'LEGACY-CANCELLED', ?, ?)", at, at);
    sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id, pdf_url)
      VALUES ('label_legacy_pending', 'order:ghi', 1, 1, 'PM', ?, 28, 'USPS', 'LEGACY-PENDING', ?, 'bought', 'staff@example.test', ?, 935, 'SANDBOX-SHIPMENT-PENDING', ?)`,
      box, pdf, at, LABEL_URL);
    sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at) VALUES ('lbl_legacy_pending', 'order:ghi', 1, 'USPS', 'LEGACY-PENDING', ?)", at);
  });

  // They load with no migration error, with their origin/main standing intact.
  expect((await shipStore().orderSummary("order:def"))!.labels).toMatchObject([{ labelId: "label_legacy_bought", status: "bought", tracking: "LEGACY-BOUGHT" }]);
  expect((await shipStore().orderSummary("order:abc"))!.labels).toMatchObject([{ labelId: "label_legacy_cancelled", status: "cancelled", tracking: "LEGACY-CANCELLED" }]);
  expect((await shipStore().orderSummary("order:ghi"))!.labels).toMatchObject([{ labelId: "label_legacy_pending", status: "bought", tracking: "LEGACY-PENDING" }]);
  // Commerce still sees only the live bought labels; the cancelled one's event was already acknowledged.
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([
    expect.objectContaining({ tracking: "LEGACY-BOUGHT" }),
    expect.objectContaining({ tracking: "LEGACY-PENDING" }),
  ]);

  // The stored bought label prints through a fresh link; the stored cancelled one refuses.
  const boughtLink = (await call("POST", "/v1/admin/labels/label_legacy_bought/print-link")).json.url as string;
  expect((await openLink(boughtLink)).status).toBe(200);
  const refusedCancelled = await call("POST", "/v1/admin/labels/label_legacy_cancelled/print-link");
  expect(refusedCancelled.status).toBe(409);
  expect(refusedCancelled.json.error).toMatchObject({ code: "LABEL_CANCELLED" });
  expect((await shipStore().labelPdf("label_legacy_cancelled"))).toBe("cancelled");
  const pdfBytes = await shipStore().labelPdf("label_legacy_bought");
  expect(new TextDecoder().decode(pdfBytes as Uint8Array)).toBe("%PDF-1.4 legacy label");
  expect((await call("POST", "/v1/admin/labels/label_legacy_cancelled/cancel")).json.error).toMatchObject({ code: "NOT_FOUND" });

  // The stored bought label cancels cleanly, and its previously issued link stops serving the PDF.
  expect((await call("POST", "/v1/admin/labels/label_legacy_bought/cancel")).status).toBe(200);
  expect((await shipStore().orderSummary("order:def"))!.labels[0]).toMatchObject({ status: "cancelled" });
  expect((await openLink(boughtLink)).status).toBe(409);
  expect((await shipStore().labelPdf("label_legacy_bought"))).toBe("cancelled");

  // The third stored row moves bought to cancel_pending on a lost cancel reply, is still held by an HTTP 401 check, and returns to bought only when Pitney Bowes proves it still live.
  pbCancel = () => { throw new TypeError("fetch failed"); };
  expect((await call("POST", "/v1/admin/labels/label_legacy_pending/cancel")).json.error).toMatchObject({ code: "CANCEL_UNCERTAIN" });
  expect((await shipStore().orderSummary("order:ghi"))!.labels[0]).toMatchObject({ status: "cancel_pending" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([]);
  pbCancel = () => Response.json({}, { status: 401 });
  expect((await call("POST", "/v1/admin/labels/label_legacy_pending/cancel")).json.error).toMatchObject({ code: "CANCEL_UNCERTAIN" });
  expect((await shipStore().orderSummary("order:ghi"))!.labels[0]).toMatchObject({ status: "cancel_pending" });
  pbCancel = () => Response.json({ errors: [{ errorCode: "1070001", errorDescription: "Cancelshipment time limit has passed." }] }, { status: 400 });
  expect((await call("POST", "/v1/admin/labels/label_legacy_pending/cancel")).json.error).toMatchObject({ code: "PITNEY_BOWES_REFUSED" });
  expect((await shipStore().orderSummary("order:ghi"))!.labels[0]).toMatchObject({ status: "bought", tracking: "LEGACY-PENDING" });
  expect((await call("GET", "/v1/labels", { scope: "ship:orders" })).json).toEqual([expect.objectContaining({ tracking: "LEGACY-PENDING" })]);
});

test("a PDF download that resumes after an uncertain cancellation returns no bytes on either PDF route", async () => {
  const { labelId, cancel, printResponse, signedResponse } = await cancelWhilePdfDownloads(true);
  expect(cancel.status).toBe(503);
  expect(cancel.json.error).toMatchObject({ code: "CANCEL_UNCERTAIN" });
  for (const response of [printResponse, signedResponse]) {
    expect(response.status).toBe(503);
    expect(response.contentType).toContain("text/html");
    expect(response.body).toContain("Cancellation not confirmed");
    expect(response.body).toContain("Check cancellation");
    expect(response.body).not.toContain("%PDF-");
  }
  // The resumed download neither served nor stored the PDF, and the cancellation standing is untouched.
  expect(await storedLabel(labelId)).toEqual({ status: "cancel_pending", pdf_len: 0 });
  expect(await shipStore().labelPdf(labelId)).toBe("cancel_pending");
});

test("a PDF download that resumes after a confirmed cancellation returns no bytes on either PDF route", async () => {
  const { labelId, cancel, printResponse, signedResponse } = await cancelWhilePdfDownloads(false);
  expect(cancel.status).toBe(200);
  for (const response of [printResponse, signedResponse]) {
    expect(response.status).toBe(409);
    expect(response.contentType).toContain("text/html");
    expect(response.body).toContain("Label cancelled");
    expect(response.body).not.toContain("%PDF-");
  }
  expect(await storedLabel(labelId)).toEqual({ status: "cancelled", pdf_len: 0 });
  expect(await shipStore().labelPdf(labelId)).toBe("cancelled");
});

test("a PDF download that fails after a concurrent confirmed cancellation returns 409 Label cancelled instead of 503 not_ready", async () => {
  const { labelId, cancel, printResponse, signedResponse } = await cancelWhilePdfDownloads(false, true);
  expect(cancel.status).toBe(200);
  for (const response of [printResponse, signedResponse]) {
    expect(response.status).toBe(409);
    expect(response.contentType).toContain("text/html");
    expect(response.body).toContain("Label cancelled");
    expect(response.body).not.toContain("Label PDF not ready");
    expect(response.body).not.toContain("%PDF-");
  }
  expect(await storedLabel(labelId)).toEqual({ status: "cancelled", pdf_len: 0 });
  expect(await shipStore().labelPdf(labelId)).toBe("cancelled");
});

test("a PDF download that fails after a concurrent uncertain cancellation returns 503 Cancellation not confirmed instead of not_ready", async () => {
  const { labelId, cancel, printResponse, signedResponse } = await cancelWhilePdfDownloads(true, true);
  expect(cancel.status).toBe(503);
  expect(cancel.json.error).toMatchObject({ code: "CANCEL_UNCERTAIN" });
  for (const response of [printResponse, signedResponse]) {
    expect(response.status).toBe(503);
    expect(response.contentType).toContain("text/html");
    expect(response.body).toContain("Cancellation not confirmed");
    expect(response.body).toContain("Check cancellation");
    expect(response.body).not.toContain("Label PDF not ready");
    expect(response.body).not.toContain("%PDF-");
  }
  expect(await storedLabel(labelId)).toEqual({ status: "cancel_pending", pdf_len: 0 });
  expect(await shipStore().labelPdf(labelId)).toBe("cancel_pending");
});

test("print-link rechecks label status after async HMAC token signing and refuses if a cancel committed mid-sign", async () => {
  await sendOrder();
  const boxId = await setUp();
  const labelId = await buyLabel(boxId);

  // Pre-mint the ES256 bearer token BEFORE spying so the spy intercepts ONLY mintPrintLink's HMAC signing.
  const adminToken = await new SignJWT({ site_id: site, scope: "ship:admin" })
    .setProtectedHeader({ alg: "ES256", kid: "synthetic" }).setIssuer(issuer).setAudience("dinkus-ship")
    .setSubject("synthetic-business").setIssuedAt().setExpirationTime("5m").sign(privateKey);

  const realSign = crypto.subtle.sign.bind(crypto.subtle);
  let hmacIntercepted = false;
  let statusAtSignTime: string | null = null;
  vi.spyOn(crypto.subtle, "sign").mockImplementation(async (algorithm, key, data) => {
    const algName = typeof algorithm === "string" ? algorithm : algorithm.name;
    const result = await realSign(algorithm, key, data);
    if (algName === "HMAC" && !hmacIntercepted) {
      hmacIntercepted = true;
      // Verify the pre-mint check already passed while the label was still bought, then commit cancel mid-sign.
      statusAtSignTime = (await storedLabel(labelId)).status;
      await runInDurableObject(shipStore(), async (_, state) => {
        state.storage.sql.exec("UPDATE labels SET status = 'cancel_pending' WHERE label_id = ?", labelId);
      });
    }
    return result;
  });

  const response = await worker.fetch(new Request(`${ORIGIN}/v1/admin/labels/${labelId}/print-link`, {
    method: "POST", headers: { authorization: `Bearer ${adminToken}` },
  }), configured());
  const body = await response.json() as Record<string, unknown>;
  expect(hmacIntercepted).toBe(true);
  expect(statusAtSignTime).toBe("bought");
  expect(response.status).toBe(503);
  expect(body.error).toMatchObject({ code: "CANCEL_UNCERTAIN" });
  expect(body.url).toBeUndefined();
});

test("owner page cancel check on a cancel_pending label while PB cancel pre-flight is unavailable renders Cancellation not confirmed, not Label not cancelled", async () => {
  await sendOrder({ test: false });
  const cookie = await signedIn();
  const box = JSON.stringify({ boxId: "box_old", name: "Small", lengthIn: 8, widthIn: 6, heightIn: 4, weightOz: 3 });
  const at = "2026-10-19T22:00:00.000Z";
  await runInDurableObject(shipStore(), async (_, state) => {
    state.storage.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at, price_cents, shipment_id)
      VALUES ('label_pending_no_pb', 'order:abc', 1, 0, 'PM', ?, 28, 'USPS', 'TRACK-PENDING-NO-PB', x'', 'cancel_pending', 'staff@example.test', ?, 935, NULL)`, box, at);
  });

  // pbCancel is null (would succeed if PB were called), proving pre-flight refused before PB without saying "Label not cancelled".
  pbCancel = null;
  const response = await request("POST", `/stores/${site}/labels/label_pending_no_pb/cancel`, { cookie });
  expect(response.status).toBe(503);
  const body = await response.text();
  expect(body).toContain("Cancellation not confirmed");
  expect(body).toContain("Back to the order");
  expect(body).not.toContain("Label not cancelled");
  expect(pbCalls.filter(call => call.method === "DELETE")).toHaveLength(0);
});
