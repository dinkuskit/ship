import type { Block, BlockResponse, FormField, LinkElement } from "@emdash-cms/blocks/server";
import type { Delivery } from "./delivery.js";
import { MAX_WEIGHT_OZ, type Address, type Box } from "./order.js";
import { SERVICES, type ServiceCode } from "./pitney.js";
import type { Label, OrderList, Prices, Quote, ShipOrder, ShipOrderRow, ShipSettings } from "./store.js";

/** The order services are offered in: Ground Advantage first, then Priority Mail, then Express. */
const SERVICE_ORDER: readonly ServiceCode[] = ["GA", "PM", "EM"];
const USPS_TRACKING = "https://tools.usps.com/go/TrackConfirmAction?tLabels=";

export function isServiceCode(code: string): code is ServiceCode {
  return Object.hasOwn(SERVICES, code);
}

/** What the prices on the page were for; `fingerprint` is empty for a replacement, which has its own confirmation. */
export interface QuotedBuy { allowed: ServiceCode[]; boxId: string; weightOz: number; fingerprint: string }

export type Toast = BlockResponse["toast"];
export interface OrderView {
  order: ShipOrder; settings: ShipSettings;
  /** Prices quoted for the typed box and weight, when "See prices" was pressed. */
  quote?: Quote;
  /** Quoted package and services preserved across a missing-purchase confirmation refusal. */
  quoted?: QuotedBuy;
  /** What the owner typed, kept across a refusal or a quote. */
  typed?: { boxId?: string; weightOz?: number; service?: string; kind?: string };
  /** Why the last press was refused, in plain words. */
  failure?: string;
  /** A local validation error keeps the editable weight and cannot advance a quote. */
  labelInputError?: { quote: boolean; weight?: string };
  /** Accept a replacement only for the attempt and order version that Ship checked. */
  replacement?: { approvalId: string; version: number; lastLabelUnverified?: boolean };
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
/** "#1001 (TEST)", or a short name for a manual shipment. */
const orderName = ({ orderId, number, test }: Pick<ShipOrderRow, "orderId" | "number" | "test">) =>
  (number !== null ? `#${number}` : orderId.startsWith("manual:") ? `Manual ${orderId.slice(7)}` : orderId) + (test ? " (TEST)" : "");
const link = (label: string, url: string, appearance: LinkElement["appearance"] = "secondary"): LinkElement =>
  ({ type: "link", label, target: { kind: "external", url }, appearance });
/** The plugin's two pages in the Store folder, linked to each other. */
export const SHIPMENTS_PATH = "/shipping";
export const SETTINGS_PATH = "/shipping-settings";
export const pageLink = (label: string, path: string, appearance: LinkElement["appearance"] = "secondary"): LinkElement =>
  ({ type: "link", label, target: { kind: "plugin-page", path }, appearance });
export const header = (text: string): Block => ({ type: "header", text });
export const context = (text: string): Block => ({ type: "context", text });
export const banner = (variant: "default" | "alert" | "error", title: string, description: string): Block => ({ type: "banner", variant, title, description });
const section = (text: string): Block => ({ type: "section", text });
/** An address as the lines on a parcel, one section each (a section cannot break lines). */
const parcelLines = (to: Address): Block[] =>
  [to.name, to.company, [to.line1, to.line2].filter(Boolean).join(", "), `${to.city}${to.region ? `, ${to.region}` : ""} ${to.postalCode}`].flatMap(text => text ? [section(text)] : []);
/** Times read in UTC, as on Commerce's order page, until stores record a time zone. */
const when = (at: string) => `${new Date(at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" })} UTC`;
const day = (at: string) => new Date(at).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
/** "12 oz", "2 lb" or "1 lb 4.5 oz", as Shopify and WooCommerce show weights. */
export function weight(oz: number): string {
  const tenths = Math.round(oz * 10), pounds = Math.floor(tenths / 160), rest = (tenths - pounds * 160) / 10;
  return pounds === 0 ? `${rest} oz` : rest === 0 ? `${pounds} lb` : `${pounds} lb ${rest} oz`;
}
const count = (quantity: number) => `${quantity} ${quantity === 1 ? "item" : "items"}`;
const tracking = (label: Label) => label.test ? `${label.tracking} (test)` : label.tracking;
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
const deliveryText = (delivery: Delivery) => DELIVERY[delivery.state];

function status(order: ShipOrder | ShipOrderRow): string {
  const labelStatus = "labelStatus" in order ? order.labelStatus : order.unconfirmed ? "unconfirmed" : order.label?.status ?? (order.labels[0]?.status === "cancelled" ? "cancelled" : null);
  const delivery = "labelStatus" in order ? order.delivery : order.label?.delivery;
  if (labelStatus === "unconfirmed") return "Purchase unconfirmed";
  if (labelStatus === "cancel_pending") return "Cancellation unconfirmed";
  if (labelStatus === "bought") return delivery ? deliveryText(delivery) : "Label bought";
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
  const dot = /^Needs label/.test(text) ? "🟡" : /^(Fix address|Delivery problem|Label cancelled|Cancelled|Cancellation unconfirmed|Purchase unconfirmed)/.test(text) ? "🔴"
    : /^Delivered/.test(text) ? "🟢" : /^(Label bought|Bought|In transit|Out for delivery)/.test(text) ? "🔵" : "⚪";
  return `${dot} ${text}`;
}

/** A click that could not be finished; the merchant sees why and can try again. */
export function problemPage(title: string, message: string): BlockResponse {
  return { blocks: [header("Shipments"), banner("error", title, message), { type: "actions", elements: [{ type: "button", label: "Try again", action_id: "list" }] }] };
}

/**
 * The orders Ship has, laid out like Shopify's and WooCommerce's order lists: counts first, then one
 * short row per order with its status and the next step. Fifty a page: EmDash refuses a Block Kit page
 * of more than 2,000 parts, which is about 175 rows.
 */
export function listPage(list: OrderList, older: boolean, toast?: Toast): BlockResponse {
  const { orders, settings, counts } = list;
  const blocks: Block[] = [header("Shipments")];
  const missing = [...(settings.sandbox ? [] : ["your Pitney Bowes sandbox keys"]), ...(settings.shipFrom ? [] : ["your ship-from address"])];
  if (missing.length) blocks.push(banner("alert", "Set up Ship first", `Add ${missing.join(" and ")} in Shipping settings to see USPS prices and buy sandbox labels.`));
  if (orders.length) {
    blocks.push({ type: "stats", items: [
      { label: "To ship", value: counts.toShip }, { label: "Fix address", value: counts.fixAddress }, { label: "On the way", value: counts.onTheWay },
    ] });
  }
  blocks.push({ type: "actions", elements: [{ type: "button", label: "Create manual shipment", action_id: "manual", ...(orders.length ? {} : { style: "primary" as const }) }] },
    { type: "table", page_action_id: "list", empty_text: "No shipments yet. Create one by hand, or connect Commerce: paid orders with a US address show here within a few minutes.",
      columns: [
        // The order number opens the order, as in Shopify's list. Three columns fit a phone.
        { key: "order", label: "Order", format: "element" }, { key: "to", label: "Ship to" }, { key: "status", label: "Status" },
      ],
      ...(list.next ? { next_cursor: list.next } : {}),
      rows: orders.map(order => ({
        order: { type: "button", label: orderName(order), action_id: "open", value: order.orderId },
        to: `${order.shipTo.name} · ${order.shipTo.city}${order.shipTo.region ? `, ${order.shipTo.region}` : ""}`, status: dotted(status(order)),
      })) });
  if (older) blocks.push(context("Older orders. Refresh goes back to the newest."));
  blocks.push({ type: "actions", elements: [
    { type: "button", label: "Refresh", action_id: "list" }, { type: "button", label: "Label history", action_id: "history" }, pageLink("Shipping settings", SETTINGS_PATH),
  ] });
  return { blocks, ...(toast ? { toast } : {}) };
}

export const field = (action_id: string, label: string, initial_value?: string | number | null, placeholder?: string): FormField =>
  ({ type: "text_input", action_id, label, ...(initial_value !== undefined && initial_value !== null && initial_value !== "" ? { initial_value: String(initial_value) } : {}), ...(placeholder ? { placeholder } : {}) });
export type Typed = Partial<Record<string, string | number>>;
export const addressFields = (typed: Typed): FormField[] => [
  field("name", "Name", typed.name), field("company", "Company (optional)", typed.company),
  field("line1", "Address", typed.line1), field("line2", "Address line 2 (optional)", typed.line2),
  field("city", "City", typed.city), field("region", "State", typed.region, "NY"), field("postalCode", "ZIP code", typed.postalCode),
];
export const sizeFields = (typed: Typed): FormField[] =>
  [field("lengthIn", "Length (in)", typed.lengthIn), field("widthIn", "Width (in)", typed.widthIn), field("heightIn", "Height (in)", typed.heightIn)];

/** A shipment that is not a Commerce order: where it goes, and the packed package. */
export function manualPage(typed: Typed = {}, failure?: string): BlockResponse {
  return { blocks: [header("Shipments"), { type: "actions", elements: [{ type: "button", label: "Back to Shipments", action_id: "list" }] },
    header("Create manual shipment"), context("For a package that is not a Commerce order. It is a TEST shipment: its label is a Pitney Bowes sandbox label and cannot be mailed."),
    { type: "form", block_id: "manual", fields: [...addressFields(typed), ...sizeFields(typed), field("weightOz", "Packed weight in ounces (16 oz = 1 lb)", typed.weightOz)],
      submit: { label: "Create shipment", action_id: "create-manual" } },
    ...(failure ? [banner("error", "Not created", failure)] : []),
  ] };
}

/** A label's status in the Labels table: its delivery, or Bought, or Cancelled with the refund. */
function labelStatus(label: Label): string {
  if (label.status === "cancel_pending") return "Cancellation unconfirmed";
  if (label.status === "cancelled") return label.refund && !label.test ? `Cancelled, refund ${label.refund.toLowerCase()}` : "Cancelled";
  return label.delivery ? deliveryText(label.delivery) : label.practice ? "Practice" : "Bought";
}

/** Item and label rows per order page. An order may have 500 lines, more than EmDash draws on one page. */
const ROWS_SHOWN = 50;

/** Every label Ship made for the order as one table (the live one included), newest first, cut at ROWS_SHOWN. */
function labelsTable(labels: Label[]): Block {
  return { type: "table", page_action_id: "labels", columns: [
    { key: "bought", label: "Bought" }, { key: "service", label: "Service" }, { key: "tracking", label: "Tracking number" },
    { key: "status", label: "Status" },
  ], rows: labels.slice(0, ROWS_SHOWN).map(label => ({
    bought: day(label.createdAt), service: `${SERVICES[label.service] ?? label.service}, ${postage(label)}`, tracking: grouped(label), status: dotted(labelStatus(label)),
  })) };
}

/** Services Pitney Bowes quoted a non-null price for, in GA, PM, EM order. */
function quotedServices(prices: Prices | undefined): ServiceCode[] {
  if (prices === undefined) return [...SERVICE_ORDER];
  return SERVICE_ORDER.filter(code => prices[code] != null);
}

/** Service to select after a quote: Ground Advantage when quoted, else the first quoted service. */
function quotedDefault(prices: Prices | undefined, typedService: string | undefined): ServiceCode | undefined {
  if (prices === undefined) return typedService !== undefined && isServiceCode(typedService) ? typedService : "GA";
  const available = quotedServices(prices);
  if (available.length === 0) return undefined;
  return available.includes("GA") ? "GA" : available[0];
}

/**
 * The label form: an editable package, then a review of that package and the services Pitney Bowes
 * priced. Edit package returns to the editor with the reviewed values. A practice label needs no quote,
 * so picking it goes straight to the buy step; so does confirming a replacement, which starts
 * from the lost purchase's package and service.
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
  const practiceOnly = !settings.sandbox;
  const practice = practiceOnly || typed.kind === "practice";
  // A local refusal ends replacement confirmation. A corrected package needs new prices.
  const buyAgain = !view.labelInputError && !practice && view.replacement?.version === order.version ? view.replacement.approvalId : undefined;
  // Only practice labels skip quoting; a replacement confirmation retains the quoted services and package.
  const available = practice ? [...SERVICE_ORDER] as ServiceCode[]
    : prices !== undefined ? quotedServices(prices)
    : buyAgain !== undefined && view.quoted ? view.quoted.allowed
    : quotedServices(prices);
  const quotedBuy: QuotedBuy | undefined = practice ? undefined
    : prices !== undefined && available.length > 0 ? { allowed: available, boxId: typed.boxId ?? box.boxId, weightOz: weightValue, fingerprint: view.quote!.fingerprint }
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
  if (!review && !(quoted && buyAgain)) {
    form.push({ type: "select", action_id: "kind", label: "Label kind", initial_value: practiceOnly || typed.kind === "practice" ? "practice" : "sandbox",
      options: [...(practiceOnly ? [] : [{ label: "Pitney Bowes sandbox (no charge)", value: "sandbox" }]),
        { label: "Practice label (no postage)", value: "practice" }] });
  }
  const lastLabelUnverified = Boolean(view.replacement?.lastLabelUnverified);
  if (quoted && buyAgain) form.push({ type: "toggle", action_id: "buyAgain", label: "Buy a new label", description: lastLabelUnverified ? "I checked my Pitney Bowes transactions and the last label was not bought." : "Pitney Bowes has no record of the last one Ship bought for this order.", initial_value: false });
  const action = (id: string) => orderAction(id, view.historyFrom);
  // A real quote carries the quoted services, box and weight on the buy submit so edits cannot bypass See prices.
  const buyTarget = `${id}:${review ? "review" : buyAgain ?? "practice"}`;
  const buyId = quotedBuy ? `${buyTarget}:${quotedBuy.allowed.join(",")}:${encodeURIComponent(quotedBuy.boxId)}:${quotedBuy.weightOz}:${quotedBuy.fingerprint}` : buyTarget;
  const blocks: Block[] = [
    ...(view.labelInputError && view.failure ? [banner("error", "Check label details", view.failure)] : []),
    ...(noRate ? [banner("alert", "No USPS rate available", "USPS returned no price for this package. Check the box and weight, then press See prices again to recheck.")] : []),
    ...(boxUnavailable ? [banner("error", "Choose another box", "The quoted box is no longer in Shipping settings. Check the package weight before getting another quote.")] : []),
    ...(review ? [section(`${box.name} · ${box.lengthIn} × ${box.widthIn} × ${box.heightIn} in · ${weightValue} oz packed`),
      context("Pitney Bowes sandbox (no charge)")] : []),
    { type: "form", block_id: `label-${order.orderId}-${quoted ? "buy" : "prices"}`, fields: form,
    submit: quoted ? { label: practice ? "Make practice label" : "Buy label", action_id: action(`buy:${buyId}`) } : { label: "See prices", action_id: action(`prices:${id}`) } }];
  if (review) {
    blocks.push({ type: "actions", elements: [{ type: "button", label: "Edit package", action_id: action("edit-package"), value: `buy:${buyId}` }] });
  } else {
    if (quoted && practice && !practiceOnly) blocks.push(context("A practice label is free and asks Pitney Bowes nothing, so there are no prices to see. Want a sandbox label instead? Press See prices."));
    else if (quoted && buyAgain) blocks.push(context(lastLabelUnverified ? "Pitney Bowes cannot confirm whether the last label was bought because the 24-hour lookup window has closed. Check your Pitney Bowes transactions, then tick Buy a new label and press Buy label to buy one, with the service you chose." : "Pitney Bowes has no record of the last label Ship bought for this order. Tick Buy a new label and press Buy label to buy one, with the service you chose."));
    if (quoted && !practiceOnly && !buyAgain) blocks.push({ type: "actions", elements: [{ type: "button", label: "See prices again", action_id: action("open"), value: order.orderId }] });
  }
  return blocks;
}

/**
 * One order, laid out like the Commerce order page and WooCommerce Shipping: who it goes to beside
 * the package or label, the label's next step, the items to pack, then every label Ship made.
 */
export function orderPage(view: OrderView, toast?: Toast): BlockResponse {
  const { order, settings } = view;
  // The order is read again after See prices. Never attach the old rates to a new Buy label action.
  if (view.quote && view.quote.version !== order.version) {
    view = { ...view, quote: undefined, failure: "The order changed. Check the updated details and get new prices before buying a label." };
  }
  const label = order.label;
  const action = (verb: string) => orderAction(`${verb}:${encodeURIComponent(order.orderId)}`, view.historyFrom);
  const quantity = order.lines.reduce((sum, line) => sum + line.quantity, 0);
  const missing = order.lines.filter(line => line.weightOz === null).length;
  const settled = !label && !order.unconfirmed;
  const next = !settled ? status(order) : order.status === "completed" ? "Completed in Commerce" : order.addressProblem ? "Fix address" : "ready to ship · No label yet";
  const back = view.historyFrom === undefined
    ? { type: "button" as const, label: "Back to Shipments", action_id: "list" }
    : { type: "button" as const, label: "Back to Label history", action_id: "history", value: { cursor: view.historyFrom } };
  const blocks: Block[] = [header("Shipments"), { type: "actions", elements: [back] },
    header(`Order ${orderName(order)}`), context(`${count(quantity)}${!settled || order.status === "completed" || order.addressProblem ? " · " : " "}${next}`)];
  blocks.push(order.test
    ? banner("alert", "TEST order", "Nothing ships and nothing is charged. It gets a free Pitney Bowes sandbox label, or a practice label, never live postage.")
    : banner("alert", "Live postage is not available yet", "This is a real order, and a sandbox label cannot be mailed, so Ship makes no label for it. Ship it another way and complete it in Commerce."));
  const canEnterLabel = settled && order.test && order.status === "processing" && !order.addressProblem && settings.shipFrom && settings.boxes.length > 0;
  // While a purchase is unconfirmed the only ways on are checking it and confirming a replacement.
  const showForm = canEnterLabel || Boolean(order.unconfirmed && view.replacement && view.replacement.version === order.version && settings.boxes.length > 0);
  const failure = view.replacement && view.replacement.version !== order.version
    ? "The order changed. Check the updated details before buying a label." : view.failure;
  if (failure && !(view.labelInputError && canEnterLabel)) blocks.push(banner("error", label ? "Not done" : order.unconfirmed ? "Not confirmed" : "No label bought", failure));
  if (order.addressProblem && settled) {
    blocks.push(banner("error", "This address cannot take a label yet", `${order.addressProblem} Correct it on the order in Commerce, which sends Ship the new address.`));
  }
  // Two columns, as on Commerce's order page: EmDash's columns never stack, so only short lines go in them.
  blocks.push({ type: "columns", columns: [
    [header("Ship to"), ...parcelLines(order.shipTo)],
    label
      ? [header("Label"), section(SERVICES[label.service] ?? label.service), section(`Tracking ${grouped(label)}`),
        section(`${label.box.name}, ${weight(label.weightOz)}`), ...(label.delivery ? [section(delivered(label.delivery))] : [])]
      : [header("Package"), section(count(quantity)), section(missing === order.lines.length ? "No item weights" : `Items weigh ${weight(order.itemsWeightOz)}`),
        section(missing ? `${missing === 1 ? "1 item has" : `${missing} items have`} no weight: weigh the package` : "Plus the box, added when you buy")],
  ] }, { type: "divider" });
  if (label?.status === "cancel_pending") {
    // The label may already be voided, so there is nothing to print and no replacement yet.
    blocks.push(
      banner("alert", "Cancellation unconfirmed", "Ship asked Pitney Bowes to cancel this label but did not get a confirmed answer. Its tracking number is held back from Commerce until this is resolved. Do not mail with this label."),
      { type: "section", text: `Label bought ${when(label.createdAt)} · ${price(label)}` },
      { type: "actions", elements: [{ type: "button", label: "Check cancellation", action_id: action("cancel"), value: label.labelId, style: "primary",
        confirm: { title: "Check this cancellation?", text: "Ship asks Pitney Bowes to cancel the label again. If Pitney Bowes confirms, or says it is already cancelled, the label is cancelled. If Pitney Bowes shows the label is still a live shipment, it is valid again. Otherwise the cancellation stays unconfirmed.", confirm: "Check cancellation", deny: "Not yet" } }] },
      context("Until the cancellation is confirmed one way or the other, Ship makes no replacement label for this order."));
  } else if (label) {
    // Print label is the one main button, beside the line saying what was bought, as Complete order sits on Commerce's page.
    const actions: Block & { type: "actions" } = { type: "actions", elements: [] };
    if (!label.practice) actions.elements.push({ type: "button", label: "Check tracking", action_id: action("track"), value: label.labelId });
    if (!label.test) actions.elements.push(link("Track on USPS", trackUrl(label)));
    actions.elements.push({ type: "button", label: "Cancel label", action_id: action("cancel"), value: label.labelId,
      confirm: { title: "Cancel this label?", text: label.practice ? "The practice label is thrown away. The order stays as it is." : "The label is voided with Pitney Bowes. The order stays as it is.", confirm: "Cancel label", deny: "Keep label", style: "danger" } });
    blocks.push({ type: "section", text: `Label bought ${when(label.createdAt)} · ${price(label)}`, ...(view.printUrl ? { accessory: link("Print label", view.printUrl, "primary") } : {}) }, actions,
      context("Print label opens the PDF in a new tab. The link works for 5 minutes; open the order again for a fresh one."));
  } else if (order.unconfirmed && !showForm) {
    blocks.push(
      banner("alert", "Purchase unconfirmed", "Ship asked Pitney Bowes for a label and got no clear answer, so it may have been bought. Ship buys nothing else for this order until that is settled."),
      { type: "actions", elements: [{ type: "button", label: "Check last label", action_id: action("check"), style: "primary" }] },
      context("Checking looks for that label at Pitney Bowes. It buys nothing."));
  } else if (order.status === "completed") {
    blocks.push(section("This order is Completed in Commerce, so Ship makes no label for it. Move it back to Processing in Commerce's Orders page first."));
  }
  blocks.push({ type: "table", page_action_id: "items", columns: [
    { key: "item", label: "Item" }, ...(order.lines.some(line => line.options) ? [{ key: "options", label: "Options" }] : []),
    { key: "quantity", label: "Qty" }, { key: "each", label: "Weight each" }, { key: "total", label: "Weight" },
  ], rows: order.lines.slice(0, ROWS_SHOWN).map(line => ({ item: line.name, options: line.options ?? "", quantity: `× ${line.quantity}`,
    each: line.weightOz === null ? "Not set" : weight(line.weightOz), total: line.weightOz === null ? "Not set" : weight(line.weightOz * line.quantity) })) });
  if (order.lines.length > ROWS_SHOWN) blocks.push(context(`Plus ${order.lines.length - ROWS_SHOWN} more. The order in Commerce lists every item.`));
  if (missing && canEnterLabel) {
    blocks.push(banner("alert", "Item weights missing", "Some items have no weight in Commerce. Weigh the whole package and update Package weight before checking prices or buying a label."));
  }
  if (showForm) {
    blocks.push(header(order.labels.length ? "Buy a new label" : "Buy a label"), ...labelForm(view));
  } else if (settled && order.test && order.status === "processing" && !order.addressProblem) {
    blocks.push(banner("alert", "Set up Ship first", "Labels need your ship-from address and at least one box size. Add them in Shipping settings, then open this order again."));
  }
  if (order.labels.length) blocks.push(header("Labels"), labelsTable(order.labels));
  if (order.labels.length > ROWS_SHOWN) blocks.push(context("Older labels are in Label history."));
  blocks.push({ type: "actions", elements: [
    ...(order.deletable ? [{ type: "button" as const, label: "Delete shipment", action_id: action("delete"), style: "danger" as const,
      confirm: { title: "Delete this shipment?", text: "It never had a label. This cannot be undone.", confirm: "Delete", deny: "Keep", style: "danger" as const } }] : []),
    pageLink("Shipping settings", SETTINGS_PATH)] });
  return { blocks, ...(toast ? { toast } : {}) };
}

/**
 * Every label the store bought, newest first, fifty at a time (ship-settings-in-admin-129), as
 * Shopify's and WooCommerce Shipping's label lists: when, which order, the service and postage,
 * tracking and where it is now. The order number opens the order.
 */
export function labelHistoryPage(history: { labels: Label[]; next?: string }, cursor: string | null): BlockResponse {
  const blocks: Block[] = [header("Shipments"), { type: "actions", elements: [{ type: "button", label: "Back to Shipments", action_id: "list" }] },
    header("Label history"), { type: "table", page_action_id: "history", empty_text: "No labels yet. Labels you buy, print or cancel show here.",
      columns: [
        { key: "bought", label: "Bought" }, { key: "order", label: "Order", format: "element" }, { key: "service", label: "Service" },
        { key: "tracking", label: "Tracking number" }, { key: "status", label: "Status" },
      ],
      ...(history.next ? { next_cursor: history.next } : {}),
      rows: history.labels.map(label => ({
        bought: day(label.createdAt), order: { type: "button", label: orderName(label), action_id: orderAction("open", cursor), value: label.orderId },
        service: `${SERVICES[label.service] ?? label.service}, ${postage(label)}`, tracking: grouped(label), status: dotted(labelStatus(label)),
      })) }];
  if (cursor !== null) blocks.push(context("Older labels. Refresh goes back to the newest."));
  blocks.push({ type: "actions", elements: [{ type: "button", label: "Refresh", action_id: "history" }] });
  return { blocks };
}
