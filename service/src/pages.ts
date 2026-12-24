import type { LabelAddress } from "./address.js";
import { deliveryText } from "./delivery.js";
import type { ShipOrder } from "./order.js";
import { signupUrl } from "./pitney.js";
import { MAX_WEIGHT_OZ, SERVICES, type Label, type OrderSummary, type Quotes, type ServiceCode, type Settings } from "./store.js";

/** Escapes text for HTML element content and attribute values. */
export function esc(value: unknown): string {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1d1d1f;--muted:#6b6b70;--line:#d9d9de;--accent:#0b5cad;--button-text:#fff;--warn:#8a4b00;--warnbg:#fff4e0;--bad:#a1121a}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--fg:#ececf0;--muted:#a0a0a8;--line:#34343a;--accent:#6aa7ff;--button-text:var(--bg);--warn:#ffcf8a;--warnbg:#3a2a10;--bad:#ff8a8f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
header{display:flex;gap:16px;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap}
header nav{display:flex;gap:16px;align-items:center;flex-wrap:wrap;overflow-wrap:anywhere}main{max-width:880px;margin:0 auto;padding:16px}
a{color:var(--accent)}h1{font-size:22px;margin:8px 0 16px}h2{font-size:17px;margin:24px 0 8px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}
.label-history{overflow-wrap:anywhere}.label-field{display:none}
.label-actions{display:flex;gap:8px 12px;flex-wrap:wrap;align-items:center}
.label-actions a{display:inline-flex;align-items:center;min-height:44px}
.label-actions button{margin:0;min-height:44px}
@media (max-width:600px){
.label-history thead{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.label-history tbody{display:block}
.label-history tr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px 16px;padding:12px 0;border-bottom:1px solid var(--line)}
.label-history td{display:block;padding:0;border:0;min-width:0}
.label-history td:first-child,.label-history td:nth-child(2),.label-history td:last-child{grid-column:1/-1}
.label-field{display:block;font-weight:600;margin-bottom:2px}
}
.muted{color:var(--muted)}.tag{display:inline-block;padding:0 6px;border-radius:4px;border:1px solid var(--line);font-size:12px}
.test{background:var(--warnbg);color:var(--warn);border-color:var(--warn)}.notice{background:var(--warnbg);color:var(--warn);padding:10px 12px;border-radius:6px;margin:12px 0}
.error{color:var(--bad);font-weight:600;max-width:68ch}form.inline{display:inline}label{display:block;margin:8px 0 2px;font-weight:600}
.label-options{display:inline-flex;align-items:center;min-height:44px;padding:0 8px}
.label-recovery{max-width:68ch}
input,select{font:inherit;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);width:100%;max-width:420px}
.label-purchase #weightOz{width:10rem}
.label-purchase .replacement{display:flex;align-items:center;gap:8px;min-height:44px}
.label-purchase .replacement input{width:auto}
@media (max-width:600px){.label-purchase select,.label-purchase #weightOz{min-height:44px;font-size:16px}}
#add-box input{border-color:var(--muted)}
#add-box :focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.box-dimensions{display:grid;gap:8px;grid-template-columns:repeat(4,minmax(0,1fr));max-width:40rem}
@media (max-width:600px){#add-box input{min-height:44px;font-size:16px}.box-dimensions{grid-template-columns:repeat(2,minmax(0,1fr))}}
.row{display:flex;gap:8px;flex-wrap:wrap}.row>div{flex:1;min-width:90px}
button{font:inherit;min-height:44px;padding:7px 14px;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:var(--button-text);cursor:pointer;margin-top:12px}
button.secondary{background:transparent;color:var(--accent)}button:disabled{opacity:.5;cursor:not-allowed}
`;

export function page(title: string, body: string, options: { site?: string; email?: string } = {}): string {
  const base = options.site ? `/stores/${encodeURIComponent(options.site)}` : "";
  const nav = options.site
    ? `<nav><a href="${base}/orders">Orders</a><a href="${base}/settings">Settings</a>${options.email
      ? `<span class="muted">${esc(options.email)}</span><form class="inline" method="post" action="/auth/sign-out"><button class="secondary" style="margin:0">Sign out</button></form>` : ""}</nav>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · DinkusKit Ship</title><style>${STYLE}</style></head>
<body><header><strong>DinkusKit Ship</strong>${nav}</header><main>${body}</main></body></html>`;
}

export function html(body: string, status = 200, headers?: HeadersInit): Response {
  const result = new Response(body, { status, headers });
  result.headers.set("content-type", "text/html; charset=utf-8");
  result.headers.set("cache-control", "no-store");
  result.headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  result.headers.set("x-content-type-options", "nosniff");
  result.headers.set("referrer-policy", "same-origin");
  return result;
}

export function messagePage(title: string, message: string, link?: { href: string; text: string }, status = 200): Response {
  return html(page(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>${link ? `<p><a href="${esc(link.href)}">${esc(link.text)}</a></p>` : ""}`), status);
}

function orderName(order: ShipOrder): string {
  return order.number === null ? order.orderId : `#${order.number}`;
}

function labelsAtOrBefore(labels: Label[], completedAt: string | undefined): Label[] {
  if (!completedAt) return labels;
  const completedMs = Date.parse(completedAt);
  if (!Number.isFinite(completedMs)) return labels;
  return labels.filter(label => {
    const createdMs = Date.parse(label.createdAt);
    return !Number.isFinite(createdMs) || createdMs <= completedMs;
  });
}

function observedAtOrBefore(candidates: Label[], completedAt: string | undefined, deliveredAt: Record<string, string> | undefined): Label[] {
  if (!deliveredAt) return [];
  const completedMs = completedAt ? Date.parse(completedAt) : NaN;
  return candidates.filter(label => {
    const observed = deliveredAt[label.labelId];
    if (!observed) return false;
    if (!Number.isFinite(completedMs)) return true;
    const obsMs = Date.parse(observed);
    return !Number.isFinite(obsMs) || obsMs <= completedMs;
  });
}

function liveLabel(summary: OrderSummary): Label | undefined {
  // Any unresolved label (bought or cancel_pending) stays live even when Commerce
  // advances the order version, so the order offers Check cancellation / Cancel and
  // no replacement until it resolves (ship#119). Once completed, restrict to labels
  // created at or before completed.at, promoting a label only when it is the sole
  // *proven* pre-completion observation and no other candidate was *possibly* observed
  // before completion (e.g. a pre-upgrade NULL-ID row).
  const completedTracking = summary.order.completed?.tracking?.trim();
  if (summary.order.status === "completed" && completedTracking) {
    const completedCarrier = summary.order.completed?.carrier?.trim().toUpperCase();
    const matching = summary.labels.filter(label =>
      label.tracking.trim() === completedTracking
      && (!completedCarrier || label.carrier.trim().toUpperCase() === completedCarrier));
    const atOrBefore = labelsAtOrBefore(matching, summary.order.completed?.at);
    if (atOrBefore.length === 0) return undefined;
    if (atOrBefore.length === 1) {
      return atOrBefore[0]!.status !== "cancelled" ? atOrBefore[0]! : undefined;
    }
    const deliveredBefore = observedAtOrBefore(atOrBefore, summary.order.completed?.at, summary.labelDeliveredAt);
    if (deliveredBefore.length !== 1) return undefined;
    const sole = deliveredBefore[0]!;
    const possiblyBefore = observedAtOrBefore(atOrBefore, summary.order.completed?.at, summary.labelPossiblyDeliveredAt);
    if (possiblyBefore.some(label => label.labelId !== sole.labelId)) return undefined;
    return sole.status !== "cancelled" ? sole : undefined;
  }
  if (summary.order.status === "completed") {
    const completedCarrier = summary.order.completed?.carrier?.trim().toUpperCase();
    const candidates = completedCarrier
      ? summary.labels.filter(label => label.carrier.trim().toUpperCase() === completedCarrier)
      : summary.labels;
    const atOrBefore = labelsAtOrBefore(candidates, summary.order.completed?.at);
    const eligible = observedAtOrBefore(atOrBefore, summary.order.completed?.at, summary.labelDeliveredAt);
    if (eligible.length !== 1) return undefined;
    const sole = eligible[0]!;
    const possiblyBefore = observedAtOrBefore(atOrBefore, summary.order.completed?.at, summary.labelPossiblyDeliveredAt);
    if (possiblyBefore.some(label => label.labelId !== sole.labelId)) return undefined;
    return sole.status !== "cancelled" ? sole : undefined;
  }
  const unresolved = summary.labels.filter(label => label.status === "bought" || label.status === "cancel_pending");
  return [...unresolved].reverse().find(label => label.status === "cancel_pending")
    ?? [...unresolved].reverse().find(label => label.version === summary.order.version)
    ?? unresolved.at(-1);
}

function addressBlock(address: Omit<ShipOrder["shipTo"], "country">): string {
  return [address.name, address.line1, address.line2, `${address.city}${address.region ? `, ${address.region}` : ""} ${address.postalCode}`]
    .filter(Boolean).map(esc).join("<br>");
}

export function ordersPage(site: string, email: string, orders: OrderSummary[]): string {
  const rows = orders.map(summary => {
    const { order } = summary;
    const label = liveLabel(summary);
    const state = label?.status === "cancel_pending" ? "Cancellation unconfirmed" : label?.delivery ? deliveryText(label.delivery, false) : order.status === "completed" ? "Completed" : label ? "Label bought" : summary.address.ok ? "Waiting for a label" : "Address needs a fix";
    return `<tr><td><a href="/stores/${encodeURIComponent(site)}/orders/${encodeURIComponent(order.orderId)}">${esc(orderName(order))}</a>
      ${order.test ? ' <span class="tag test">TEST</span>' : ""}</td><td>${esc(order.shipTo.name)}<br><span class="muted">${esc(order.shipTo.city)}${order.shipTo.region ? `, ${esc(order.shipTo.region)}` : ""}</span></td>
      <td>${order.lines.reduce((sum, line) => sum + line.quantity, 0)}</td><td>${esc(state)}</td></tr>`;
  }).join("");
  const body = orders.length
    ? `<table><thead><tr><th>Order</th><th>Ship to</th><th>Items</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p class="muted">No orders yet. Paid orders with a delivery address arrive here from Commerce.</p>`;
  return page("Orders", `<h1>Orders</h1>${body}`, { site, email });
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

function labelRow(site: string, label: Label, current: boolean): string {
  const base = `/stores/${encodeURIComponent(site)}/labels/${encodeURIComponent(label.labelId)}`;
  const actions = label.status === "bought"
    ? `<div class="label-actions"><a href="${base}.pdf" target="_blank" rel="noopener">Open PDF to print</a>
       <form class="inline" method="post" action="${base}/cancel"><button class="secondary">Cancel label</button></form></div>`
    : label.status === "cancel_pending"
    ? `<div class="label-actions"><span class="muted">Cancellation unconfirmed. Ship asked Pitney Bowes to cancel this label and got no confirmed answer, so it may already be voided. Its tracking number is held back from Commerce. Do not mail with it.</span>
       <form class="inline" method="post" action="${base}/cancel"><button class="secondary">Check cancellation</button></form></div>`
    : `<span class="muted">Cancelled${label.refund && !label.test ? ". USPS refunds your postage account, which can take up to 14 days." : ""}</span>`;
  return `<tr role="row"><td role="cell"><span class="label-field" aria-hidden="true">Service</span>${esc(SERVICES[label.service])}${label.practice ? ' <span class="tag test">PRACTICE</span>' : label.test ? ' <span class="tag test">TEST SANDBOX</span>' : ""}${current ? "" : ' <span class="muted">(older order version)</span>'}</td>
    <td role="cell"><span class="label-field" aria-hidden="true">Tracking</span>${esc(label.tracking)}${label.delivery ? `<br><span class="muted">${esc(deliveryText(label.delivery))}, ${esc(label.delivery.at.replace("T", " ").slice(0, 16))} UTC</span>` : ""}</td><td role="cell"><span class="label-field" aria-hidden="true">Package</span>${esc(label.box.name)}, ${esc(label.weightOz)} oz</td>
    <td role="cell"><span class="label-field" aria-hidden="true">Postage</span>${label.priceCents === null ? '<span class="muted">—</span>' : `${money(label.priceCents)}${label.test ? ' <span class="muted">(sandbox, not charged)</span>' : ""}`}</td><td role="cell"><span class="label-field" aria-hidden="true">Actions</span>${actions}</td></tr>`;
}

/** What the label form shows besides the order: an error, the owner's last choices, prices. */
export interface LabelForm {
  error?: string; fields?: Record<string, string>; quotes?: Quotes; retryTransactionId?: string; reopenLabel?: boolean;
  /** Pitney Bowes can no longer say whether the last label was bought, so the owner has to. */
  lastLabelUnverified?: boolean;
  /** The latest completion's shipped email. */
  shippedEmail?: { state: string; sentAt: number | null } | null;
}

const EMAIL_STATES: Record<string, string> = {
  pending: "Ship is sending the shipped email.",
  sent: "Ship sent the shipped email.",
  no_recipient: "Ship sends no email for this order: it has no address to send to. The Store emails plugin, when installed, tells the shopper that an order shipped.",
  failed: "The shipped email could not be sent.",
  expired: "The shipped email could not be sent in time and was dropped.",
};

export function orderPage(site: string, email: string, summary: OrderSummary, settings: Settings, options: LabelForm = {}): string {
  const { order } = summary;
  const { error, fields = {}, quotes } = options;
  const label = liveLabel(summary);
  const knownWeight = order.lines.reduce((sum, line) => sum + (line.weightOz ?? 0) * line.quantity, 0);
  const missingWeight = order.lines.some(line => line.weightOz === undefined);
  const lines = order.lines.map(line => `<tr><td>${esc(line.name)}${line.options ? `<br><span class="muted">${esc(line.options)}</span>` : ""}</td><td>${line.quantity}</td>
    <td>${line.weightOz === undefined ? '<span class="muted">not set</span>' : `${esc(line.weightOz)} oz`}</td>
    <td>${line.unitPrice ? `$${(Number(line.unitPrice.minor) / 100).toFixed(2)}` : '<span class="muted">—</span>'}</td></tr>`).join("");
  const notices: string[] = [];
  const sandbox = order.test && settings.testSandbox;
  const sandboxRecoveryBlocked = Boolean(summary.pendingPackage && order.test && !sandbox);
  if (sandbox) notices.push("This is a TEST order. Ship makes a free Pitney Bowes sandbox label: nothing is charged and it is not real postage, so never mail with it.");
  else if (order.test && !sandboxRecoveryBlocked) notices.push("This is a TEST order. Ship makes a practice label marked \"TEST - NOT POSTAGE\" and buys no postage.");
  else if (!settings.postageConnected) notices.push("Pitney Bowes is not connected to Ship yet, so only TEST orders can get labels.");
  else if (!settings.postageAccount) notices.push(`Connect your Pitney Bowes postage account in <a href="/stores/${encodeURIComponent(site)}/settings">Settings</a> before buying labels for real orders.`);
  if (!summary.address.ok) notices.push(summary.address.problem);
  if (!settings.shipFrom) notices.push(`Add your ship-from address in <a href="/stores/${encodeURIComponent(site)}/settings">Settings</a> before buying labels.`);
  if (!settings.boxes.length) notices.push(`Add your box sizes in <a href="/stores/${encodeURIComponent(site)}/settings">Settings</a> before buying labels.`);
  if (missingWeight) notices.push("Some items have no weight in Commerce, so check the package weight before buying.");
  const blocked = order.status !== "processing" || Boolean(label) || !summary.address.ok || !settings.shipFrom || !settings.boxes.length ||
    (!order.test && (!settings.postageConnected || !settings.postageAccount));
  const base = `/stores/${encodeURIComponent(site)}/orders/${encodeURIComponent(order.orderId)}`;
  const retryTransactionId = blocked || sandboxRecoveryBlocked || !summary.pendingPackage ? undefined : options.retryTransactionId;
  const lookupLabel = Boolean(summary.pendingPackage && !retryTransactionId);
  const draft = retryTransactionId ? summary.pendingPackage : undefined;
  const requestedBox = fields.boxId ?? draft?.boxId;
  const chosenBox = settings.boxes.find(box => box.boxId === requestedBox) ?? (draft ? undefined : settings.boxes[0]);
  const weight = chosenBox ? fields.weightOz ?? (draft ? String(draft.weightOz) : String(Math.round((knownWeight + chosenBox.weightOz) * 10) / 10)) : "";
  const requestedService = fields.service ?? draft?.service;
  const chosenService = requestedService && requestedService in SERVICES ? requestedService : "GA";
  const price = (code: ServiceCode) => {
    if (!quotes || !(code in quotes)) return "";
    const cents = quotes[code];
    return cents === null || cents === undefined ? " (not available for this package)" : `: ${money(cents)}`;
  };
  const recovering = Boolean(retryTransactionId || lookupLabel);
  const disabled = blocked ? " disabled" : "";
  const postageButton = sandbox
    ? `<button name="kind" value="sandbox"${disabled}>Make sandbox label</button>`
    : `<button${disabled}>Buy label</button>`;
  const actions = retryTransactionId ? postageButton
    : order.test && !sandbox
      ? `<button name="kind" value="practice"${disabled}>Make practice label</button>`
      : `<button class="secondary" formaction="${base}/prices"${disabled}>See prices</button> ${postageButton}${sandbox
        ? ` <button class="secondary" name="kind" value="practice"${disabled}>Make practice label instead</button>` : ""}`;
  const recovery = sandboxRecoveryBlocked
    ? `<p class="label-recovery">Contact DinkusKit support to restore sandbox access, then check the last label. Ship won't make a practice label while the last sandbox purchase is unresolved.</p>`
    : lookupLabel ? `<form class="label-purchase" method="post" action="${base}/labels">
      <input type="hidden" name="version" value="${order.version}">
      <input type="hidden" name="intent" value="lookup">
      <p>Check whether Pitney Bowes bought the last label. This does not buy postage.</p>
      <button>Check last label</button></form>` : "";
  const form = order.status === "completed"
    ? `<p>This order is Completed in Commerce${order.completed?.tracking ? ` with tracking ${esc(order.completed.tracking)}` : ""}.</p>${
      options.shippedEmail && EMAIL_STATES[options.shippedEmail.state] ? `<p class="muted">${esc(EMAIL_STATES[options.shippedEmail.state])}${order.test && options.shippedEmail.state !== "no_recipient" ? " TEST orders email you, never the shopper." : ""}</p>` : ""}${recovery}`
    : label?.status === "cancel_pending" ? `<p>Ship asked Pitney Bowes to cancel this order's label and got no confirmed answer, so the label may already be voided. Its tracking number is held back from Commerce. Press Check cancellation on the label above to ask Pitney Bowes again.</p>`
    : label ? `<p>This order has a label. Commerce marks it Completed with the tracking number on its next check.</p>${recovery}`
    : recovery || (options.reopenLabel ? `<p><a class="label-options" href="${base}">Reopen label options</a></p>`
    : `<form class="label-purchase" method="post" action="${base}/labels">
      <input type="hidden" name="version" value="${order.version}">
      ${retryTransactionId && settings.shipFrom ? `<p><strong>Ship from</strong><br>${settings.shipFrom.company ? `${esc(settings.shipFrom.company)}<br>` : ""}${addressBlock(settings.shipFrom)}</p>` : ""}
      <label for="boxId">Box</label><select id="boxId" name="boxId" required>${!chosenBox ? '<option value="" selected disabled>Choose a box</option>' : ""}${settings.boxes.map(box =>
        `<option value="${esc(box.boxId)}"${box === chosenBox ? " selected" : ""}>${esc(box.name)}: ${box.lengthIn} × ${box.widthIn} × ${box.heightIn} in, ${box.weightOz} oz empty</option>`).join("")}</select>
      <label for="weightOz">Package weight (oz)</label>
      <input id="weightOz" name="weightOz" type="number" step="0.1" min="0.1" max="${MAX_WEIGHT_OZ}" required value="${esc(weight)}">
      <p class="muted">Items ${Math.round(knownWeight * 10) / 10} oz plus the empty box. Change it if your scale says otherwise.</p>
      <label for="service">Service</label><select id="service" name="service">${Object.entries(SERVICES).map(([code, name]) =>
        `<option value="${code}"${code === chosenService ? " selected" : ""}>${esc(name)}${esc(price(code as ServiceCode))}</option>`).join("")}</select>
      ${retryTransactionId ? `<input type="hidden" name="retryTransactionId" value="${esc(retryTransactionId)}"><label class="replacement"><input type="checkbox" name="buyAgain" value="${esc(retryTransactionId)}"> ${options.lastLabelUnverified ? "I checked my Pitney Bowes transactions and the last label was not bought. Buy a new label" : "Buy a new label (Pitney Bowes has no record of the last one)"}</label>` : `<input type="hidden" name="intent" value="buy">`}
      ${!recovering && sandbox ? `<p class="muted">Sandbox prices come from Pitney Bowes's test system. Nothing is charged to any postage account.</p>`
      : !recovering && !order.test ? `<p class="muted">${quotes ? "Prices come from your Pitney Bowes postage account." : "Check prices before buying, or buy at the price Pitney Bowes charges."} Postage is paid from your Pitney Bowes postage account.</p>` : ""}
      ${actions}${recovering ? ` <a class="label-options" href="${base}">Check last label instead</a>` : ""}</form>`);
  const labels = summary.labels.length
    ? `<h2 id="labels-heading">Labels</h2><table class="label-history" role="table" aria-labelledby="labels-heading"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Service</th><th role="columnheader" scope="col">Tracking</th><th role="columnheader" scope="col">Package</th><th role="columnheader" scope="col">Postage</th><th role="columnheader" scope="col">Actions</th></tr></thead><tbody role="rowgroup">${summary.labels.map(item => labelRow(site, item, item.version === order.version)).join("")}</tbody></table>`
    : "";
  return page(`Order ${orderName(order)}`, `<p><a href="/stores/${encodeURIComponent(site)}/orders">← Orders</a></p>
    <h1>Order ${esc(orderName(order))}${order.test ? ' <span class="tag test">TEST</span>' : ""}</h1>
    ${error ? `<p class="error">${esc(error)}</p>` : ""}${notices.map(text => `<div class="notice">${text.includes("<a ") ? text : esc(text)}</div>`).join("")}
    <h2>Ship to</h2><p>${addressBlock(order.shipTo)}</p>
    <h2>In the box</h2><table><thead><tr><th>Item</th><th>Qty</th><th>Weight each</th><th>Price paid each</th></tr></thead><tbody>${lines}</tbody></table>
    ${labels}<h2>${label || order.status === "completed" ? "Shipping" : lookupLabel ? "Check shipping label" : "Create shipping label"}</h2>${form}`, { site, email });
}

/** Real orders' labels are paid from the owner's own Pitney Bowes postage account (decision 2a). */
function postageBox(base: string, email: string, settings: Settings): string {
  const account = settings.postageAccount;
  if (account) {
    const details = [account.company, account.accountEnding ? `postage account ending ${account.accountEnding}` : null, account.email].filter(Boolean).map(esc).join(" · ");
    return `<h2>Postage</h2><p>Connected to Pitney Bowes: ${details || "your postage account"}.</p>
      <p class="muted">Labels for real orders are paid from this account. Pitney Bowes charges your card there, not DinkusKit.</p>
      <form method="post" action="${base}/postage/disconnect"><button class="secondary">Disconnect Pitney Bowes</button></form>`;
  }
  const intro = `<h2>Postage</h2><p>To buy USPS labels for real orders, you need your own Pitney Bowes postage account. Pitney Bowes charges postage to the card you add there, not DinkusKit. TEST orders don't need one.</p>`;
  if (!settings.signupDeveloperId) return `${intro}<p class="muted">Connecting a Pitney Bowes account isn't available in Ship yet.</p>`;
  const from = settings.shipFrom;
  const link = signupUrl(settings.signupDeveloperId, {
    email, name: from?.name, company: from?.company ?? settings.storeName ?? undefined,
    line1: from?.line1, line2: from?.line2, city: from?.city, state: from?.region, postalCode: from?.postalCode,
  });
  return `${intro}${settings.testSandbox ? '<p class="muted">Ship is on the Pitney Bowes sandbox, so this makes a test account and nothing is charged.</p>' : ""}
    <p><strong>1.</strong> <a href="${esc(link)}" target="_blank" rel="noopener noreferrer">Create your Pitney Bowes account</a> (opens Pitney Bowes with your details filled in). Add a card there; Pitney Bowes refills your postage balance automatically. Use this link: an account made elsewhere may not connect.</p>
    <p><strong>2.</strong> Come back here and connect it. Ship sends your username and password to Pitney Bowes once to find your account, and never keeps your password.</p>
    <form method="post" action="${base}/postage" autocomplete="off">
      <div><label for="pbUsername">Pitney Bowes username</label><input id="pbUsername" name="username" required autocomplete="off"></div>
      <div><label for="pbPassword">Pitney Bowes password</label><input id="pbPassword" name="password" type="password" required autocomplete="off"></div>
      <button>Connect Pitney Bowes</button></form>`;
}

export type BoxDraft = Partial<Record<"name" | "lengthIn" | "widthIn" | "heightIn" | "weightOz", string>>;

export function settingsPage(site: string, email: string, settings: Settings, error?: { message: string; boxDraft?: BoxDraft }): string {
  const from = settings.shipFrom;
  const draft = error?.boxDraft;
  const field = (name: string, label: string, value = "", required = true, id = name) =>
    `<div><label for="${id}">${esc(label)}</label><input id="${id}" name="${name}" value="${esc(value)}"${required ? " required" : ""}></div>`;
  const base = `/stores/${encodeURIComponent(site)}/settings`;
  const boxes = settings.boxes.map(box => `<tr><td>${esc(box.name)}</td><td>${box.lengthIn} × ${box.widthIn} × ${box.heightIn} in</td><td>${box.weightOz} oz</td>
    <td><form class="inline" method="post" action="${base}/boxes/${encodeURIComponent(box.boxId)}/remove"><button class="secondary" style="margin:0">Remove</button></form></td></tr>`).join("");
  return page("Settings", `<h1>Settings</h1>${error && !draft ? `<p class="error">${esc(error.message)}</p>` : ""}
    <h2>Ship from</h2><p class="muted">The return address printed on every label.</p>
    <form method="post" action="${base}/ship-from">
      ${field("name", "Name", from?.name)}${field("company", "Company (optional)", from?.company, false)}
      ${field("line1", "Address", from?.line1)}${field("line2", "Address line 2 (optional)", from?.line2, false)}
      <div class="row">${field("city", "City", from?.city)}${field("region", "State", from?.region)}${field("postalCode", "ZIP code", from?.postalCode)}</div>
      <button>Save ship-from address</button></form>
    ${postageBox(base, email, settings)}
    <h2>Shipping email</h2><p class="muted">The Store emails plugin tells the shopper when an order completes. Ship itself emails only on stores whose older Commerce still sends orders to Ship directly: from orders@dinkuskit.com under ${settings.storeName ? `the name ${esc(settings.storeName)} (your store's Site title)` : "your store's Site title"}, with replies going here.</p>
    <form method="post" action="${base}/reply-to">${field("replyTo", "Reply-to email", settings.replyTo ?? "")}
      <button>Save reply-to email</button></form>
    <h2>Box sizes</h2>${boxes ? `<table><thead><tr><th>Name</th><th>Size</th><th>Empty weight</th><th></th></tr></thead><tbody>${boxes}</tbody></table>` : '<p class="muted">No box sizes yet.</p>'}
    <form id="add-box" method="post" action="${base}/boxes#add-box"${draft ? ' tabindex="-1" aria-describedby="box-error"' : ""}>
      ${draft && error ? `<p class="error" id="box-error" role="alert">${esc(error.message)}</p>` : ""}
      ${field("name", "Box name", draft?.name, true, "boxName")}
      <div class="box-dimensions">${field("lengthIn", "Length (in)", draft?.lengthIn)}${field("widthIn", "Width (in)", draft?.widthIn)}${field("heightIn", "Height (in)", draft?.heightIn)}${field("weightOz", "Empty weight (oz)", draft ? draft.weightOz : "0")}</div>
      <button>Add box size</button></form>`, { site, email });
}

export type { LabelAddress };
