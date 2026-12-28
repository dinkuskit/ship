import type { Block, BlockResponse, ButtonElement, FormField, LinkElement } from "@emdash-cms/blocks/server";
import type { ConnectedTo } from "./connect.js";
import type { Delivery, Box, HistoryLabel, Label, LabelHistory, Prices, ServiceCode, ShipOrder, ShipOrderRow, ShipPages, ShipSettings } from "./ship.js";

/** The Shipping pages, drawn fresh from hosted Ship's answers; nothing here is kept. */
export const SERVICES: Record<ServiceCode, string> = { GA: "USPS Ground Advantage", PM: "USPS Priority Mail", EM: "USPS Priority Mail Express" };
/** The order services are offered in: Ground Advantage first, then Priority Mail, then Express. */
export const SERVICE_ORDER: readonly ServiceCode[] = ["GA", "PM", "EM"];
export const MAX_WEIGHT_OZ = 70 * 16;
const USPS_TRACKING = "https://tools.usps.com/go/TrackConfirmAction?tLabels=";

export function isServiceCode(code: string): code is ServiceCode {
  return Object.hasOwn(SERVICES, code);
}

export interface QuotedBuy { allowed: ServiceCode[]; boxId: string; weightOz: number }

export type Toast = BlockResponse["toast"];
export interface OrderView {
  order: ShipOrder; settings: ShipSettings; pages: ShipPages | null;
  /** Prices Ship quoted for the typed box and weight, when "See prices" was pressed. */
  quote?: { version: number; prices: Prices };
  /** Quoted package and services preserved across a missing-purchase confirmation refusal. */
  quoted?: QuotedBuy;
  /** What the owner typed, kept across a refusal or a quote. */
  typed?: { boxId?: string; weightOz?: number; service?: string; kind?: string };
  /** Why the last press was refused, shown as it came from Ship. */
  failure?: string;
  /** A local validation error keeps the editable weight and cannot advance a quote. */
  labelInputError?: { quote: boolean; weight?: string };
  /** Accept a replacement only for the attempt and order version that Ship checked. */
  replacement?: { transactionId: string; version: number; lastLabelUnverified?: boolean };
  /** The five-minute link that opens the live label's PDF in a new tab. */
  printUrl?: string;
  /** undefined: opened from Shipments; null: opened from the newest Label history page. */
  historyFrom?: string | null;
}

/** Carry the history page through order actions without keeping per-editor state. */
function orderAction(actionId: string, historyFrom: string | null | undefined): string {
  return historyFrom === undefined ? actionId : `history-order:${encodeURIComponent(historyFrom ?? "")}:${actionId}`;
}

export const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const orderName = (order: ShipOrder | ShipOrderRow) => (order.number === null ? order.orderId : `#${order.number}`) + (order.test ? " (TEST)" : "");
export const link = (label: string, url: string, appearance: LinkElement["appearance"] = "secondary"): LinkElement =>
  ({ type: "link", label, target: { kind: "external", url }, appearance });
/** The plugin's two pages in the Store folder, linked to each other. */
export const SHIPMENTS_PATH = "/shipping";
export const SETTINGS_PATH = "/shipping-settings";
export const pageLink = (label: string, path: string, appearance: LinkElement["appearance"] = "secondary"): LinkElement =>
  ({ type: "link", label, target: { kind: "plugin-page", path }, appearance });
export const header = (text: string): Block => ({ type: "header", text });
export const context = (text: string): Block => ({ type: "context", text });
export const banner = (variant: "default" | "alert" | "error", title: string, description: string): Block => ({ type: "banner", variant, title, description });
export const section = (text: string): Block => ({ type: "section", text });
/** An address as the lines on a parcel, one section each (a section cannot break lines). */
const parcelLines = (to: ShipOrder["shipTo"]): Block[] =>
  [to.name, to.lines.join(", "), `${to.city}${to.region ? `, ${to.region}` : ""} ${to.postalCode}`].map(section);
/** Times read in UTC, as on Commerce's order page, until stores record a time zone. */
const when = (at: string) => `${new Date(at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC`;
export const day = (at: string) => new Date(at).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
/** "12 oz", "2 lb" or "1 lb 4.5 oz", as Shopify and WooCommerce show weights. */
export function weight(oz: number): string {
  const tenths = Math.round(oz * 10), pounds = Math.floor(tenths / 160), rest = (tenths - pounds * 160) / 10;
  return pounds === 0 ? `${rest} oz` : rest === 0 ? `${pounds} lb` : `${pounds} lb ${rest} oz`;
}
const count = (quantity: number) => `${quantity} ${quantity === 1 ? "item" : "items"}`;
const tracking = (label: Label) => label.test ? `${label.tracking} (test, not trackable)` : label.tracking;
/** A tracking number in USPS's groups of four, so it wraps in a narrow column. */
const grouped = (label: Label) => label.test ? tracking(label) : label.tracking.replace(/(.{4})(?=.)/g, "$1 ");
/** What a label cost, short, for the Labels table. */
const postage = (label: Label) => label.practice ? "free practice label" : label.priceCents === null ? "price not recorded" : `${money(label.priceCents)}${label.test ? " sandbox, not charged" : ""}`;
/** "In transit · Nov 13, 2026, 9:12 AM UTC", with the scan's note when there is a problem. */
const delivered = (delivery: Delivery) => `${deliveryText(delivery)}${delivery.state === "problem" && delivery.note ? `: ${delivery.note}` : ""} · ${when(delivery.at)}`;
const trackUrl = (label: Label) => `${USPS_TRACKING}${encodeURIComponent(label.tracking)}`;

/** One line on what a label costs: nothing in the sandbox or on a practice label, else what Pitney Bowes charged. */
function price(label: Label): string {
  if (label.practice) return "Free practice label, no postage";
  if (label.test) return `${label.priceCents === null ? "" : `${money(label.priceCents)} `}sandbox price, nothing charged`;
  return label.priceCents === null ? "Charged to your Pitney Bowes postage account" : `${money(label.priceCents)} from your Pitney Bowes postage account`;
}

const DELIVERY: Record<Delivery["state"], string> = { in_transit: "In transit", out_for_delivery: "Out for delivery", delivered: "Delivered", problem: "Delivery problem" };
/** "Delivered", or "Delivery problem: Delivery attempted", with the scan's day when asked. */
function deliveryText(delivery: Delivery, withNote = false): string {
  const phrase = withNote && delivery.note && delivery.state === "problem" ? `${DELIVERY[delivery.state]}: ${delivery.note}` : DELIVERY[delivery.state];
  return withNote ? `${phrase}, ${delivery.at.replace("T", " ").slice(0, 16)} UTC` : phrase;
}

function status(order: ShipOrder | ShipOrderRow): string {
  const labelStatus = "labelStatus" in order ? order.labelStatus : order.label ? order.label.status : order.labels.some(item => item.status === "cancel_pending") ? "cancel_pending" : order.labels.at(-1)?.status === "cancelled" ? "cancelled" : null;
  const delivery = "labelStatus" in order ? order.delivery : order.label?.delivery;
  if (labelStatus === "cancel_pending") return "Cancellation unconfirmed";
  if (labelStatus === "bought" && delivery) return deliveryText(delivery);
  if (labelStatus === "bought") return "Label bought";
  if (order.addressProblem && order.status === "processing") return "Fix address";
  if (labelStatus === "cancelled") return "Label cancelled";
  return order.status === "completed" ? "Completed" : "Needs label";
}

/**
 * A status with a coloured dot, as Shopify and WooCommerce colour theirs: yellow waits on you, red needs fixing,
 * blue is on its way, green arrived, white is done elsewhere. Block Kit 1.4 draws every badge black, so the colour
 * travels in the text until EmDash lets a table badge pick a colour.
 */
function dotted(text: string): string {
  const dot = /^Needs label/.test(text) ? "🟡" : /^(Fix address|Delivery problem|Label cancelled|Cancelled|Cancellation unconfirmed)/.test(text) ? "🔴"
    : /^Delivered/.test(text) ? "🟢" : /^(Label bought|Bought|In transit|Out for delivery)/.test(text) ? "🔵" : "⚪";
  return `${dot} ${text}`;
}

/**
 * The plugin is not connected to DinkusKit.com yet, or its key stopped working. An Administrator presses
 * Connect; the business owner approves at DinkusKit.com. No other plugin has to connect first.
 */
export function connectPage(isAdmin: boolean, failure?: string): BlockResponse {
  return { blocks: [
    header("Shipments"),
    banner(failure ? "error" : "default", failure ? "Connect Ship again" : "Connect Ship", failure ??
      "Connect this plugin to DinkusKit.com to buy and print postage labels. Ship connects on its own: the business owner approves at DinkusKit.com, and connecting turns Ship on for this store."),
    isAdmin
      ? { type: "actions", elements: [{ type: "button", label: failure ? "Connect again" : "Connect", action_id: "connect", style: "primary" }, link("DinkusKit.com", "https://dinkuskit.com/")] }
      : context("Ask an Administrator of this site to press Connect on this page."),
  ] };
}

/**
 * The store is already connected to DinkusKit (store-connect-approve-once-125): one Finish setup press, no
 * second Approve. It also turns Ship on for the store (store-connect-ship-on-at-setup-126).
 */
export function finishPage(isAdmin: boolean, retry = false): BlockResponse {
  return { blocks: [
    header("Shipments"),
    retry
      ? banner("default", "Try Ship setup again", "Ship could not confirm the last attempt. Start a fresh attempt without asking the owner to approve again.")
      : banner("default", "Almost ready: this store is already connected to DinkusKit",
        "Press Finish setup to connect Ship to the same business and turn Ship on for this store. The business owner gets an email saying Ship joined."),
    isAdmin
      ? { type: "actions", elements: [{ type: "button", label: "Finish setup", action_id: "finish_setup", style: "primary" }] }
      : context("Ask an Administrator of this site to press Finish setup on this page."),
  ] };
}

const PLUGIN_LABELS: Record<ConnectedTo["plugins"][number], string> = { commerce: "Commerce", payments: "Payments", ship: "Ship" };
/** connect-shows-siblings-133: the business and the DinkusKit plugins that share this store, in plain words. */
export function connectedToLine(shared: ConnectedTo): string {
  const names = shared.plugins.map(name => PLUGIN_LABELS[name]);
  const list = names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `Connected to ${shared.business} on DinkusKit. DinkusKit plugins on this store: ${list}. To disconnect one, open Your stores at DinkusKit.com.`;
}

/** A Connect waits for the business owner's Approve at DinkusKit.com, which sends them back here. */
export function pendingPage(verificationUri: string, checked = false): BlockResponse {
  return { blocks: [
    header("Shipments"),
    banner("default", "Approve at DinkusKit.com", "The business owner opens this link, signs in to DinkusKit.com and presses Approve. Anyone helping can send the owner the same link."),
    ...(checked ? [context("Not approved yet.")] : []),
    { type: "actions", elements: [
      { type: "link", label: "Approve at DinkusKit.com", target: { kind: "external", url: verificationUri }, appearance: "primary" },
      { type: "button", label: "Check", action_id: "check" },
      { type: "button", label: "Cancel", action_id: "cancel_connect" },
    ] },
  ] };
}

/** A lost Finish setup reply is not an instruction to ask for owner approval. */
export function unconfirmedPage(isAdmin: boolean, checked = false): BlockResponse {
  return { blocks: [
    header("Shipments"),
    banner("default", "Ship setup not confirmed", checked ? "Ship is still waiting for confirmation." : "Ship did not get confirmation from DinkusKit.com."),
    context(isAdmin ? "Check the status or cancel this attempt to start again." : "Check the status or ask an Administrator to start again."),
    { type: "actions", elements: [
      { type: "button", label: "Check setup", action_id: "check", style: "primary" },
      ...(isAdmin ? [{ type: "button", label: "Cancel setup", action_id: "cancel_connect" } as const] : []),
    ] },
  ] };
}

/** Ship could not be used for this click; the owner sees why, and Ship's own page, where there is one, stays one click away. */
export function problemPage(pages: ShipPages | null, title: string, message: string): BlockResponse {
  return { blocks: [header("Shipments"), banner("error", title, message), { type: "actions", elements: [
    { type: "button", label: "Try again", action_id: "list" },
    ...(pages ? [link("Open Ship", pages.orders)] : []),
  ] }] };
}

/** Paid orders waiting to ship, newest first within each status, as hosted Ship lists them. */
/**
 * Orders per Shipping page. EmDash refuses a Block Kit page of more than 2,000 parts, which is about
 * 175 order rows, and hosted Ship sends up to 200, so the list shows them a page at a time.
 */
export const ORDERS_PER_PAGE = 50;

/** The list page's start, from the cursor its Load more sends; the first page for anything else. */
export function pageStart(value: unknown): number {
  const cursor = typeof value === "object" && value !== null ? (value as { cursor?: unknown }).cursor : undefined;
  return typeof cursor === "string" && /^\d{1,4}$/.test(cursor) ? Number(cursor) : 0;
}

/** Waiting for a label: paid, still Processing, no live or unconfirmed-cancel label and an address USPS takes. */
const toShip = (order: ShipOrderRow) => order.status === "processing" && order.labelStatus !== "bought" && order.labelStatus !== "cancel_pending" && !order.addressProblem;

/**
 * The orders Ship has, laid out like Shopify's and WooCommerce's order lists: counts first, then one
 * short row per order with its status and the next step. Fifty a page, as hosted Ship sends up to 200.
 */
export function listPage(pages: ShipPages | null, orders: ShipOrderRow[], settings: ShipSettings, toast?: Toast, from = 0, shared: ConnectedTo | null = null): BlockResponse {
  const start = from < orders.length ? from : 0;
  const shown = orders.slice(start, start + ORDERS_PER_PAGE);
  const next = start + ORDERS_PER_PAGE < orders.length ? String(start + ORDERS_PER_PAGE) : undefined;
  const blocks: Block[] = [header("Shipments")];
  if (!settings.shipFrom || settings.boxes.length === 0) {
    blocks.push(banner("alert", "Set up Ship first", "Labels need your ship-from address and at least one box size. Add them in Shipping settings; they are kept there for every order."));
  } else if (!settings.postageConnected) {
    blocks.push(banner("alert", "Pitney Bowes is not connected", "Real orders need your own Pitney Bowes postage account, connected in Shipping settings. TEST orders get free sandbox or practice labels either way."));
  }
  if (orders.length) {
    blocks.push({ type: "stats", items: [
      { label: "To ship", value: orders.filter(toShip).length },
      { label: "Fix address", value: orders.filter(order => order.status === "processing" && order.labelStatus !== "bought" && order.labelStatus !== "cancel_pending" && order.addressProblem).length },
      { label: "On the way", value: orders.filter(order => order.labelStatus === "bought" && order.delivery?.state !== "delivered").length },
    ] });
  }
  blocks.push({ type: "table", page_action_id: "list", empty_text: "No paid orders have reached Ship yet. Commerce sends each paid order with a US address here within a few minutes.",
    columns: [
      // The order number opens the order, as in Shopify's list; blue while it waits for a label. Three columns fit a phone.
      { key: "order", label: "Order", format: "element" }, { key: "to", label: "Ship to" }, { key: "status", label: "Status" },
    ],
    ...(next ? { next_cursor: next } : {}),
    rows: shown.map(order => ({
      order: { type: "button", label: orderName(order), action_id: "open", value: order.orderId,  }, to: `${order.shipTo.name} · ${order.shipTo.city}${order.shipTo.region ? `, ${order.shipTo.region}` : ""}`, status: dotted(status(order)),
    })),
  });
  if (orders.length > ORDERS_PER_PAGE) blocks.push(context(`Orders ${start + 1} to ${start + shown.length} of ${orders.length}, newest first. Refresh goes back to the newest.`));
  if (shared && shared.plugins.length) blocks.push(context(connectedToLine(shared)));
  blocks.push({ type: "actions", elements: [
    { type: "button", label: "Refresh", action_id: "list" }, { type: "button", label: "Label history", action_id: "history" },
    pageLink("Shipping settings", SETTINGS_PATH), ...(pages ? [link("Open Ship", pages.orders)] : []),
  ] });
  return { blocks, ...(toast ? { toast } : {}) };
}

/** A label's status in the Labels table: its delivery, or Bought, or Cancelled with the refund. */
function labelStatus(label: Label): string {
  if (label.status === "cancel_pending") return "Cancellation unconfirmed";
  if (label.status === "cancelled") return label.refund && !label.test ? `Cancelled, refund ${label.refund.toLowerCase()}` : "Cancelled";
  return label.delivery ? deliveryText(label.delivery) : label.practice ? "Practice" : "Bought";
}

/**
 * Item and label rows per order page. EmDash refuses a Block Kit page of more than 2,000 parts and Ship
 * takes orders of up to 500 lines, so each table shows this many and says that Open in Ship has the rest.
 */
export const ROWS_SHOWN = 50;

/** "Plus 3 more items. Open in Ship lists every item." under a table cut at ROWS_SHOWN, or nothing. */
const more = (total: number, noun: string, plural: string): Block[] => total > ROWS_SHOWN
  ? [context(`Plus ${total - ROWS_SHOWN} more ${total - ROWS_SHOWN === 1 ? noun : plural}. Open in Ship lists every ${noun}.`)] : [];

/** Every label Ship made for the order as one table (the live one included), newest first whatever order Ship sends them in, cut at ROWS_SHOWN. */
function labelsTable(labels: Label[]): Block {
  return { type: "table", page_action_id: "labels", columns: [
    { key: "bought", label: "Bought" }, { key: "service", label: "Service" }, { key: "tracking", label: "Tracking number" },
    { key: "status", label: "Status" },
  ], rows: [...labels].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, ROWS_SHOWN).map(label => ({
    bought: day(label.createdAt), service: `${SERVICES[label.service] ?? label.service}, ${postage(label)}`, tracking: grouped(label), status: dotted(labelStatus(label)),
  })) };
}

/** Services Pitney Bowes quoted a non-null price for, in GA, PM, EM order. */
export function quotedServices(prices: Prices | undefined): ServiceCode[] {
  if (prices === undefined) return [...SERVICE_ORDER];
  return SERVICE_ORDER.filter(code => prices[code] != null);
}

/** Service to select after a quote: Ground Advantage when quoted, else the first quoted service. */
export function quotedDefault(prices: Prices | undefined, typedService: string | undefined): ServiceCode | undefined {
  if (prices === undefined) return typedService !== undefined && isServiceCode(typedService) ? typedService : "GA";
  const available = quotedServices(prices);
  if (available.length === 0) return undefined;
  return available.includes("GA") ? "GA" : available[0];
}

/**
 * The label form: an editable package, then a review of that package and the services Pitney Bowes
 * priced. Edit package returns to the editor with the reviewed values. A practice label needs no quote,
 * so picking it goes straight to the buy step; so does Ship's "tick Buy a new label" refusal,
 * which keeps the quoted package and services unless the owner submits an invalid package or service.
 * A quote that prices no service stays on "See prices" with the box and weight editable to recheck.
 */
function labelForm(view: OrderView): Block[] {
  const { order, settings, typed = {} } = view;
  const selectedBox = settings.boxes.find(candidate => candidate.boxId === typed.boxId);
  const boxUnavailable = view.quote !== undefined && typed.boxId !== undefined && !selectedBox;
  const prices = boxUnavailable ? undefined : view.quote?.prices;
  const box = selectedBox ?? settings.boxes[0]!;
  const packed = typed.weightOz ?? Math.round((order.itemsWeightOz + box.weightOz) * 10) / 10;
  const weightValue = Math.max(0.1, Math.min(MAX_WEIGHT_OZ, packed));
  const id = `${order.version}:${encodeURIComponent(order.orderId)}`;
  const boxOption = (candidate: Box) => ({ label: `${candidate.name}: ${candidate.lengthIn} × ${candidate.widthIn} × ${candidate.heightIn} in, ${weight(candidate.weightOz)} empty`, value: candidate.boxId });
  const practiceOnly = order.test && !settings.testSandbox;
  const practice = practiceOnly || (order.test && typed.kind === "practice");
  // A local refusal ends replacement confirmation. A corrected sandbox or live package needs new prices.
  const buyAgain = !view.labelInputError && !practice && view.replacement?.version === order.version ? view.replacement.transactionId : undefined;
  // Only practice labels skip quoting; a replacement confirmation retains the quoted services and package.
  const available = practice ? [...SERVICE_ORDER] as ServiceCode[]
    : prices !== undefined ? quotedServices(prices)
    : buyAgain !== undefined && view.quoted ? view.quoted.allowed
    : quotedServices(prices);
  const quotedBuy: QuotedBuy | undefined = practice ? undefined
    : prices !== undefined && available.length > 0 ? { allowed: available, boxId: typed.boxId ?? box.boxId, weightOz: weightValue }
    : buyAgain !== undefined ? view.quoted
    : undefined;
  const noRate = prices !== undefined && !practice && buyAgain === undefined && available.length === 0;
  const quoted = !view.labelInputError?.quote && !noRate && (prices !== undefined || practice || (buyAgain !== undefined && quotedBuy !== undefined));
  const review = quoted && prices !== undefined && !practice && !buyAgain && quotedBuy !== undefined;
  const form: FormField[] = review ? [] : [
    { type: "select", action_id: "boxId", label: "Box", options: settings.boxes.map(boxOption), initial_value: box.boxId },
    // A text field: the browser's number field rejects most tenths of an ounce as "not a valid value".
    { type: "text_input", action_id: "weightOz", label: `Package weight in ounces, items plus box (16 oz = 1 lb)`, initial_value: view.labelInputError?.weight ?? String(weightValue), placeholder: "28.5" },
  ];
  if (quoted) {
    const selectedService = prices !== undefined && !practice && buyAgain === undefined
      ? quotedDefault(prices, typed.service) ?? "GA"
      : buyAgain !== undefined && quotedBuy
        ? (typed.service !== undefined && (available as readonly string[]).includes(typed.service) ? typed.service as ServiceCode : available.includes("GA") ? "GA" : available[0] ?? "GA")
        : quotedDefault(undefined, typed.service) ?? "GA";
    // Radio choices, as Shopify and WooCommerce Shipping list rates: each quoted service and its price in view.
    form.push({ type: "radio", action_id: "service", label: prices === undefined ? "USPS service" : "USPS service and price", initial_value: selectedService,
      options: available.map(code => ({ value: code, label: prices === undefined || practice || buyAgain !== undefined ? SERVICES[code]
        : `${SERVICES[code]} · ${money(prices[code]!)}` })) });
  }
  if (order.test && !review && !(quoted && buyAgain)) {
    form.push({ type: "select", action_id: "kind", label: "Label kind", initial_value: practiceOnly || typed.kind === "practice" ? "practice" : "sandbox",
      options: [...(practiceOnly ? [] : [{ label: "Pitney Bowes sandbox (no charge)", value: "sandbox" }]),
        { label: "Practice label (no postage)", value: "practice" }] });
  }
  const lastLabelUnverified = Boolean(view.replacement?.lastLabelUnverified);
  if (quoted && buyAgain) form.push({ type: "toggle", action_id: "buyAgain", label: "Buy a new label", description: lastLabelUnverified ? "I checked my Pitney Bowes transactions and the last label was not bought." : "Pitney Bowes has no record of the last one Ship bought for this order.", initial_value: false });
  const action = (id: string) => orderAction(id, view.historyFrom);
  // A real quote carries the quoted services, box and weight on the buy submit so edits cannot bypass See prices.
  const buyTarget = `${id}:${review ? (order.test ? "review-sandbox" : "review") : buyAgain ?? "fresh"}`;
  const buyId = quotedBuy ? `${buyTarget}:${quotedBuy.allowed.join(",")}:${encodeURIComponent(quotedBuy.boxId)}:${quotedBuy.weightOz}` : buyTarget;
  const blocks: Block[] = [
    ...(view.labelInputError && view.failure ? [banner("error", "Check label details", view.failure)] : []),
    ...(noRate ? [banner("alert", "No USPS rate available", "USPS returned no price for this package. Check the box and weight, then press See prices again to recheck.")] : []),
    ...(boxUnavailable ? [banner("error", "Choose another box", "The quoted box is no longer in Shipping settings. Check the package weight before getting another quote.")] : []),
    ...(review ? [section(`${box.name} · ${box.lengthIn} × ${box.widthIn} × ${box.heightIn} in · ${weightValue} oz packed`),
      ...(order.test ? [context("Pitney Bowes sandbox (no charge)")] : [])] : []),
    { type: "form", block_id: `label-${order.orderId}-${quoted ? "buy" : "prices"}`, fields: form,
    submit: quoted ? { label: practice ? "Make practice label" : "Buy label", action_id: action(`buy:${buyId}`) } : { label: "See prices", action_id: action(`prices:${id}`) } }];
  if (review) {
    blocks.push({ type: "actions", elements: [{ type: "button", label: "Edit package", action_id: action("edit-package"), value: `buy:${buyId}` }] });
  } else {
    if (quoted && practice && !practiceOnly) blocks.push(context("A practice label is free and asks Pitney Bowes nothing, so there are no prices to see. Want a sandbox label instead? Press See prices."));
    else if (quoted && buyAgain) blocks.push(context(lastLabelUnverified ? "Pitney Bowes cannot confirm whether the last label was bought because the 24-hour lookup window has closed. Check your Pitney Bowes transactions, then tick Buy a new label and press Buy label to buy one, with the service you chose." : "Pitney Bowes has no record of the last label Ship bought for this order. Tick Buy a new label and press Buy label to buy one, with the service you chose."));
    if (quoted && !practiceOnly) blocks.push({ type: "actions", elements: [{ type: "button", label: "See prices again", action_id: action("open"), value: order.orderId }] });
  }
  return blocks;
}

/**
 * One order, laid out like the Commerce order page and WooCommerce Shipping: who it goes to beside
 * the package or label, the label's next step, the items to pack, then every label Ship made.
 */
export function orderPage(view: OrderView, toast?: Toast): BlockResponse {
  const { order, settings, pages } = view;
  // The order is read again after See prices. Never attach the old rates to a new Buy label action.
  if (view.quote && view.quote.version !== order.version) {
    view = { ...view, quote: undefined, failure: "The order changed in Commerce. Check the updated details and get new prices before buying a label." };
  }
  const label = order.label;
  const pendingCancels = order.labels.filter(item => item.status === "cancel_pending");
  // A manual completion may not identify a Ship label. Keep the one outstanding purchase
  // cancellable without treating it as the shipment or offering to print it.
  const purchases = !label && order.status === "completed" && !pendingCancels.length
    ? order.labels.filter(item => item.status === "bought") : [];
  const unmatched = purchases.length === 1 ? purchases[0] : undefined;
  const quantity = order.lines.reduce((sum, line) => sum + line.quantity, 0);
  const missing = order.lines.filter(line => line.weightOz === null).length;
  const next = label || pendingCancels.length > 0 ? status(order) : order.status === "completed" ? "Completed in Commerce" : order.addressProblem ? "Fix address" : "ready to ship · No label yet";
  const back = view.historyFrom === undefined
    ? { type: "button" as const, label: "Back to Shipments", action_id: "list" }
    : { type: "button" as const, label: "Back to Label history", action_id: "history", value: { cursor: view.historyFrom } };
  const blocks: Block[] = [header("Shipments"), { type: "actions", elements: [back] },
    header(`Order ${orderName(order)}`), context(`${count(quantity)}${label || pendingCancels.length > 0 || order.status === "completed" || order.addressProblem ? " · " : " "}${next}`)];
  if (order.test) blocks.push(banner("alert", "TEST order", "Nothing ships and nothing is charged. A TEST order gets a free Pitney Bowes sandbox label, or a practice label, never live postage."));
  const canEnterLabel = !label && order.status === "processing" && !order.addressProblem && settings.shipFrom
    && settings.boxes.length > 0 && (order.test || settings.postageConnected);
  const failure = view.replacement && view.replacement.version !== order.version
    ? "The order changed in Commerce. Check the updated details before buying a label." : view.failure;
  if (failure && !(view.labelInputError && canEnterLabel)) blocks.push(banner("error", label || unmatched || pendingCancels.length ? "Not done" : "No label bought", failure));
  if (order.addressProblem && !label) {
    blocks.push(banner("error", "This address cannot take a label yet", `${order.addressProblem} Correct it on the order in Commerce; Commerce sends Ship the corrected address.`));
  }
  // Two columns, as on Commerce's order page: EmDash's columns never stack, so only short lines go in them.
  blocks.push({ type: "columns", columns: [
    [header("Ship to"), ...parcelLines(order.shipTo)],
    label
      ? [header("Label"), section(SERVICES[label.service] ?? label.service), section(`Tracking ${grouped(label)}`),
        section(`${label.box.name}, ${weight(label.weightOz)}`), ...(label.delivery ? [section(delivered(label.delivery))] : [])]
      : [header("Package"), section(count(quantity)), section(missing === order.lines.length ? "No item weights in Commerce" : `Items weigh ${weight(order.itemsWeightOz)}`),
        section(missing ? `${missing === 1 ? "1 item has" : `${missing} items have`} no weight: weigh the package` : "Plus the box, added when you buy")],
  ] }, { type: "divider" });
  const cancelButton = (item: Label): ButtonElement => {
    const effect = item.practice ? "The practice label is thrown away. The order stays as it is in Commerce." :
      item.test ? "The sandbox label is voided with Pitney Bowes. The order stays as it is in Commerce." :
      "The label is voided with Pitney Bowes and USPS refunds your postage account within about 14 days. The order stays as it is in Commerce.";
    return { type: "button", label: "Cancel label", action_id: orderAction(`cancel:${encodeURIComponent(order.orderId)}`, view.historyFrom), value: item.labelId,
      confirm: { title: "Cancel this label?", text: label ? effect : `Tracking ${grouped(item)}. ${effect}`, confirm: "Cancel label", deny: "Keep label", style: "danger" } };
  };
  const pendingCancelBlocks = (pending: Label): Block[] => [
    banner("alert", "Cancellation unconfirmed",
      "Ship asked Pitney Bowes to cancel this label but did not get a confirmed answer, so Ship does not know yet whether it is cancelled. The tracking number is held back from Commerce until this is resolved. Do not mail with this label."),
    { type: "section", text: `Label bought ${when(pending.createdAt)} · ${price(pending)}` },
    { type: "actions", elements: [{ type: "button", label: "Check cancellation", action_id: orderAction(`cancel:${encodeURIComponent(order.orderId)}`, view.historyFrom), value: pending.labelId, style: "primary",
      confirm: { title: "Check this cancellation?", text: "Ship asks Pitney Bowes to cancel the label again. If Pitney Bowes confirms, or says it is already cancelled, the label is cancelled. If Pitney Bowes shows the label is still a live shipment, it is valid again and Commerce gets its tracking number. Otherwise the cancellation stays unconfirmed and the tracking number stays held back. The order stays as it is in Commerce either way.", confirm: "Check cancellation", deny: "Not yet" } }] },
    context("Until the cancellation is confirmed one way or the other, Ship makes no replacement label for this order."),
  ];
  if (label?.status === "cancel_pending") {
    // A cancel Pitney Bowes never confirmed (ship#119): the label may already be voided, so
    // there is nothing to print and no replacement yet — only checking the cancellation,
    // which asks Pitney Bowes again through the same cancel action.
    blocks.push(...pendingCancelBlocks(label));
  } else if (label) {
    // Print label is the one main button, beside the line saying what was bought, as Complete order sits on Commerce's page.
    const bought: Block = { type: "section", text: `Label bought ${when(label.createdAt)} · ${price(label)}`, ...(view.printUrl ? { accessory: link("Print label", view.printUrl, "primary") } : {}) };
    const actions: Block & { type: "actions" } = { type: "actions", elements: [] };
    if (!label.test) actions.elements.push(link("Track on USPS", trackUrl(label)));
    actions.elements.push(cancelButton(label));
    blocks.push(bought, actions,
      context(view.printUrl ? "Print label opens the PDF in a new tab. The link works for 5 minutes; open the order again for a fresh one."
        : "Ship could not make a print link just now. Open the order again, or print from Ship's own page."));
  } else if (unmatched && (!unmatched.delivery || unmatched.delivery.state === "problem")) {
    blocks.push(section("Ship could not match this label to the completed shipment. Cancel it only if you did not use it."),
      section(`Tracking ${grouped(unmatched)}`), context(`Label bought ${when(unmatched.createdAt)} · ${price(unmatched)}`),
      { type: "actions", elements: [cancelButton(unmatched)] });
  } else if (order.status === "completed" && !pendingCancels.length) {
    blocks.push(section("Ship cannot make a new label while this order is Completed in Commerce. Check Orders to see if you can move it back to Processing."));
  }
  // Keep Check cancellation reachable even when Commerce completed an order without tracking while an
  // unpolled label is still cancel_pending (where order.label is null) or another label is pending,
  // capped so primary + extra Check cancellation controls never exceed ROWS_SHOWN (50).
  const extraPending = pendingCancels.filter(pending => pending.labelId !== label?.labelId);
  const extraLimit = Math.max(0, ROWS_SHOWN - (label?.status === "cancel_pending" ? 1 : 0));
  for (const pending of extraPending.slice(0, extraLimit)) blocks.push(...pendingCancelBlocks(pending));
  const hiddenPending = extraPending.length - extraLimit;
  if (hiddenPending > 0) {
    blocks.push(context(`Plus ${hiddenPending} more ${hiddenPending === 1 ? "unconfirmed cancellation" : "unconfirmed cancellations"}. Open in Ship lists every unconfirmed cancellation.`));
  }
  blocks.push({ type: "table", page_action_id: "items", columns: [
    { key: "item", label: "Item" }, ...(order.lines.some(line => line.options) ? [{ key: "options", label: "Options" }] : []),
    { key: "quantity", label: "Qty" }, { key: "each", label: "Weight each" }, { key: "total", label: "Weight" },
  ], rows: order.lines.slice(0, ROWS_SHOWN).map(line => ({ item: line.name, options: line.options ?? "", quantity: `× ${line.quantity}`,
    each: line.weightOz === null ? "Not set" : weight(line.weightOz), total: line.weightOz === null ? "Not set" : weight(line.weightOz * line.quantity) })) }, ...more(order.lines.length, "item", "items"));
  if (missing && !label && order.status === "processing") {
    blocks.push(banner("alert", "Item weights missing", "Some items have no weight in Commerce. Weigh the whole package and update Package weight before checking prices or buying a label."));
  }
  if (!label && order.status === "processing" && !order.addressProblem) {
    if (!settings.shipFrom || settings.boxes.length === 0) {
      blocks.push(banner("alert", "Set up Ship first", "Labels need your ship-from address and at least one box size. Add them in Shipping settings, then open this order again."));
    } else if (!order.test && !settings.postageConnected) {
      blocks.push(banner("alert", "Connect your Pitney Bowes account first", "Real orders' labels are paid from your own Pitney Bowes postage account. Connect it in Shipping settings, then open this order again."));
    } else {
      blocks.push(header(order.labels.length ? "Buy a new label" : "Buy a label"), ...labelForm(view));
    }
  }
  if (order.labels.length) blocks.push(header("Labels"), labelsTable(order.labels), ...more(order.labels.length, "label", "labels"));
  blocks.push({ type: "actions", elements: [...(pages ? [link("Open in Ship", pages.order(order.orderId))] : []), pageLink("Shipping settings", SETTINGS_PATH)] });
  return { blocks, ...(toast ? { toast } : {}) };
}

/** "#1001", or the order id when Commerce sent no number, for a label history row. */
const historyOrder = (label: HistoryLabel) => (label.number === null ? label.orderId : `#${label.number}`) + (label.test ? " (TEST)" : "");

/**
 * Every label the store bought, newest first, fifty at a time (ship-settings-in-admin-129), as
 * Shopify's and WooCommerce Shipping's label lists: when, which order, the service and postage,
 * tracking and where it is now. The order number opens the order.
 */
export function labelHistoryPage(pages: ShipPages | null, history: LabelHistory, cursor: string | null): BlockResponse {
  const blocks: Block[] = [header("Shipments"), { type: "actions", elements: [{ type: "button", label: "Back to Shipments", action_id: "list" }] },
    header("Label history"), { type: "table", page_action_id: "history", empty_text: "No labels yet. Labels you buy, print or cancel show here.",
      columns: [
        { key: "bought", label: "Bought" }, { key: "order", label: "Order", format: "element" }, { key: "service", label: "Service" },
        { key: "tracking", label: "Tracking number" }, { key: "status", label: "Status" },
      ],
      ...(history.next ? { next_cursor: history.next } : {}),
      rows: history.labels.map(label => ({
        bought: day(label.createdAt), order: { type: "button", label: historyOrder(label), action_id: orderAction("open", cursor), value: label.orderId },
        service: `${SERVICES[label.service] ?? label.service}, ${postage(label)}`, tracking: grouped(label), status: dotted(labelStatus(label)),
      })) }];
  if (cursor !== null) blocks.push(context("Older labels. Refresh goes back to the newest."));
  blocks.push({ type: "actions", elements: [{ type: "button", label: "Refresh", action_id: "history" }, ...(pages ? [link("Open Ship", pages.orders)] : [])] });
  return { blocks };
}
