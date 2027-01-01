import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import { BudgetError, budgeted } from "./budget.js";
import { errorText, ShipError } from "./errors.js";
import { printToken } from "./keys.js";
import { MAX_WEIGHT_OZ } from "./order.js";
import { isServiceCode, labelHistoryPage, listPage, manualPage, money, orderPage, problemPage, SETTINGS_PATH, type OrderView, type QuotedBuy, type Toast, type Typed } from "./pages.js";
import { settingsAdmin } from "./settings.js";
import { shipStore, type Label, type LabelRequest, type ShipStore } from "./store.js";

/** EmDash's Editor role; Administrators are above it. Lower roles never see Shipping. */
const EDITOR = 40;
/** Only an Administrator sees or changes the store's Pitney Bowes keys. */
const ADMIN = 50;

/** `page` is the plugin page the press came from, as EmDash names it: "/shipping" or "/shipping-settings". */
interface Action { type: "block_action"; action_id: string; value?: unknown; page?: string }
interface Submit { type: "form_submit"; action_id: string; values: Record<string, unknown>; page?: string }
export type Interaction = { type: "page_load"; page?: string } | Action | Submit;

function interaction(input: unknown): Interaction | null {
  if (typeof input !== "object" || input === null) return null;
  const value = input as Record<string, unknown>;
  const page = typeof value.page === "string" ? { page: value.page } : {};
  if (value.type === "page_load") return { type: "page_load", ...page };
  if (value.type === "block_action" && typeof value.action_id === "string") return { type: "block_action", action_id: value.action_id, value: value.value, ...page };
  if (value.type === "form_submit" && typeof value.action_id === "string" && typeof value.values === "object" && value.values !== null) {
    return { type: "form_submit", action_id: value.action_id, values: value.values as Record<string, unknown>, ...page };
  }
  return null;
}

interface Target { verb: "prices" | "buy"; version: number; orderId: string; practice?: true; approvalId?: string; quoted?: QuotedBuy }

/**
 * `prices:<version>:<order>`, `buy:<version>:<order>:practice`, or
 * `buy:<version>:<order>:<review, or the replacement being confirmed>:<services>:<box>:<weight oz>:<fingerprint>`.
 */
function target(actionId: string): Target | null {
  const found = /^(prices|buy):(\d{1,15}):([^:]+)(?::(practice|review|shp[a-z0-9]{22})(?::([A-Z,]+):([^:]+):(\d+(?:\.\d)?):([0-9a-f]{0,16}))?)?$/.exec(actionId);
  if (!found) return null;
  const [, verb, version, order, intent, services, box, weight, fingerprint] = found;
  try {
    const base = { verb: verb as Target["verb"], version: Number(version), orderId: decodeURIComponent(order!) };
    if (verb === "prices") return intent ? null : base;
    if (intent === "practice") return services ? null : { ...base, practice: true };
    const allowed = services?.split(",") ?? [], weightOz = Number(weight);
    if (!intent || !allowed.length || !allowed.every(isServiceCode) || weightOz < 0.1 || weightOz > MAX_WEIGHT_OZ) return null;
    return { ...base, ...(intent === "review" ? {} : { approvalId: intent }), quoted: { allowed, boxId: decodeURIComponent(box!), weightOz, fingerprint: fingerprint! } };
  } catch {
    return null;
  }
}

function text(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) ? value : undefined;
}

/** Keep the label draft separately so validation can fail without losing the merchant's choices. */
function labelDraft(values: Record<string, unknown>): NonNullable<OrderView["typed"]> {
  const weight = typeof values.weightOz === "number" ? values.weightOz : typeof values.weightOz === "string" ? Number(values.weightOz.trim().replace(/\s*oz\.?$/i, "") || NaN) : NaN;
  const weightOz = Math.round(weight * 10) / 10;
  return { boxId: text(values.boxId), weightOz: Number.isFinite(weightOz) ? weightOz : undefined,
    service: text(values.service), kind: text(values.kind) };
}

/** Check the draft before asking for prices or a label. */
function labelRequest({ verb, version, practice, approvalId, quoted }: Target, typed: NonNullable<OrderView["typed"]>, by: string): LabelRequest {
  const { boxId, weightOz, service } = typed;
  if (!boxId) throw new ShipError("INPUT", "Pick a box.");
  if (weightOz === undefined || weightOz < 0.1 || weightOz > MAX_WEIGHT_OZ) throw new ShipError("INPUT", `Enter the package weight in ounces, from 0.1 to ${MAX_WEIGHT_OZ} (70 lb).`);
  if (service !== undefined && !isServiceCode(service)) throw new ShipError("INPUT", "Pick a USPS service.");
  if (practice && typed.kind !== undefined && typed.kind !== "practice") throw new ShipError("INPUT", "Press See prices before buying a sandbox label.");
  if (verb === "buy" && !practice) {
    // A replacement shows no price, so its package may be corrected; its confirmation covers the order, address and boxes.
    if (!approvalId && (boxId !== quoted?.boxId || weightOz !== quoted.weightOz)) {
      throw new ShipError("INPUT", "Box or weight changed after checking prices. Press See prices again before buying a label.");
    }
    if (service === undefined || !quoted?.allowed.includes(service)) {
      throw new ShipError("INPUT", "That USPS service is not available for this package. Press See prices again and pick an available service.");
    }
  }
  return { version, boxId, weightOz, by, practice: practice === true, ...(service ? { service } : {}),
    ...(quoted ? { fingerprint: quoted.fingerprint } : {}), ...(approvalId ? { approvalId } : {}) };
}

/** A page of a list, or its first page when the cursor is one EmDash cannot use any more. */
async function pageOf<T>(cursor: string | undefined, read: (cursor: string | undefined) => Promise<T>): Promise<T> {
  try {
    return await read(cursor);
  } catch (error) {
    if (!cursor || error instanceof BudgetError) throw error;
    return read(undefined);
  }
}

/** Load more sends the previous page's `next`; anything else starts at the newest. */
function pageCursor(value: unknown): string | undefined {
  const cursor = typeof value === "object" && value !== null ? (value as { cursor?: unknown }).cursor : undefined;
  return typeof cursor === "string" && cursor.length > 0 && cursor.length <= 4096 ? cursor : undefined;
}

/**
 * The Shipping pages' one private route. EmDash lets only Editors and Administrators
 * in (content:edit_any); the check here is the belt to that permission's braces.
 */
export async function shippingAdmin(route: SandboxedRouteContext, host: PluginContext): Promise<BlockResponse> {
  const user = route.user;
  if (route.ui?.surface !== "admin-page" || typeof user?.role !== "number" || user.role < EDITOR) {
    return { blocks: [{ type: "banner", variant: "error", title: "Shipping is for Editors and Administrators", description: "Ask an Administrator of this site to buy or print labels." }] };
  }
  const input = interaction(route.input);
  if (!input) return { blocks: [] };
  const budget = budgeted(host), { ctx } = budget, store = shipStore(budget);
  const settings = input.page === SETTINGS_PATH;
  try {
    if (settings) return await settingsAdmin(input, user.role >= ADMIN, ctx, store);
    return await shipments(input, ctx, store, user.email || user.id, route.request.url);
  } catch (error) {
    if (error instanceof ShipError) return problemPage("Not done", error.message);
    ctx.log.error("Shipping page failed", { message: errorText(error) });
    return problemPage("Something went wrong", "Ship could not finish that. Try again in a moment. If you were buying or cancelling a label, open the order first to see where it stands.");
  }
}

async function shipments(sent: Interaction, ctx: PluginContext, store: ShipStore, by: string, requestUrl: string): Promise<BlockResponse> {
  let input = sent, historyFrom: OrderView["historyFrom"];
  if (sent.type !== "page_load" && sent.action_id.startsWith("history-order:")) {
    const wrapped = /^history-order:([^:]*):(.+)$/.exec(sent.action_id);
    if (!wrapped) return { blocks: [] };
    try { historyFrom = decodeURIComponent(wrapped[1]!) || null; } catch { return { blocks: [] }; }
    input = { ...sent, action_id: wrapped[2]! };
  }

  /** The order as it is right now, with a fresh five-minute print link when it has a live label. */
  async function openOrder(orderId: string, extra: Partial<OrderView> = {}, toast?: Toast): Promise<BlockResponse> {
    const { order, settings } = await store.order(orderId);
    let printUrl: string | undefined;
    if (order.label?.status === "bought") {
      // The site's own address when EmDash knows it, else the one this page was asked for on.
      const origin = new URL(URL.canParse(ctx.site.url) ? ctx.site.url : requestUrl).origin;
      printUrl = `${origin}/_emdash/api/plugins/${ctx.plugin.id}/label?token=${await printToken(ctx.settings, order.label.labelId)}`;
    }
    return orderPage({ order, settings, printUrl, historyFrom, ...extra }, toast);
  }

  /** Does one thing to an order. A refusal keeps the order's page, with the reason and what was typed. */
  async function act(orderId: string, work: () => Promise<Toast>, kept: Partial<OrderView> = {}, version?: number): Promise<BlockResponse> {
    let toast: Toast;
    try {
      toast = await work();
    } catch (error) {
      if (!(error instanceof ShipError) || error.code === "NOT_FOUND") throw error;
      const replacement = error.approvalId && version !== undefined
        ? { approvalId: error.approvalId, version, lastLabelUnverified: error.code === "LAST_LABEL_UNVERIFIED" } : undefined;
      return openOrder(orderId, { ...kept, failure: error.message, replacement });
    }
    return openOrder(orderId, {}, toast);
  }
  const found = (label: Label, version: number): Toast => ({ type: "success", message: label.practice ? "Practice label made."
    : label.version !== version ? `Label found for an earlier order revision. Check the address before shipping. Tracking ${label.tracking}.`
    : `Label bought${label.priceCents === null ? "" : `, ${money(label.priceCents)}${label.test ? " sandbox" : ""}`}. Tracking ${label.tracking}.` });

  if (input.type === "form_submit") {
    if (input.action_id === "create-manual") {
      let orderId: string;
      try {
        orderId = await store.createManual(input.values);
      } catch (error) {
        if (!(error instanceof ShipError)) throw error;
        return manualPage(typedFields(input.values), error.message);
      }
      return openOrder(orderId, {}, { type: "success", message: "Shipment created." });
    }
    const wanted = target(input.action_id);
    if (!wanted) return { blocks: [] };
    const { orderId, version, quoted, approvalId } = wanted, typed = labelDraft(input.values);
    if (quoted && !approvalId) {
      // The review has no package fields. Anything submitted for them is checked against the quote, never replaced by it.
      if (!Object.hasOwn(input.values, "boxId")) typed.boxId = quoted.boxId;
      if (!Object.hasOwn(input.values, "weightOz")) typed.weightOz = quoted.weightOz;
    }
    let request: LabelRequest;
    try {
      request = labelRequest(wanted, typed, by);
    } catch (error) {
      if (!(error instanceof ShipError)) throw error;
      const rawWeight = input.values.weightOz;
      // Text fields have no length cap in Block Kit. Reflect a bounded draft,
      // or leave it blank rather than replacing an oversized paste with a weight.
      return openOrder(orderId, { failure: error.message, typed, labelInputError: { quote: !wanted.practice, weight: typeof rawWeight === "string" ? text(rawWeight) ?? "" : undefined } });
    }
    if (wanted.verb === "prices") {
      // A practice label asks Pitney Bowes nothing, so there is nothing to quote: straight to the buy step.
      if (typed.kind === "practice") return openOrder(orderId, { typed });
      let quote: OrderView["quote"];
      try {
        quote = await store.prices(orderId, request);
      } catch (error) {
        if (!(error instanceof ShipError) || error.code === "NOT_FOUND") throw error;
        return openOrder(orderId, { typed, failure: error.message });
      }
      return openOrder(orderId, { typed, quote });
    }
    // Left unticked, a replacement form only looks for the last label again.
    if (approvalId && input.values.buyAgain !== true) request.approvalId = undefined;
    return act(orderId, async () => found(await store.buy(orderId, request), version), { typed, ...(quoted ? { quoted } : {}) }, version);
  }

  if (input.type === "block_action") {
    if (input.action_id === "open" && typeof input.value === "string") return openOrder(input.value);
    if (input.action_id === "manual") return manualPage();
    if (input.action_id === "history") {
      const cursor = pageCursor(input.value);
      return labelHistoryPage(await pageOf(cursor, from => store.history(from ?? null)), cursor ?? null);
    }
    if (input.action_id === "edit-package" && typeof input.value === "string") {
      const review = target(input.value);
      return review?.quoted ? openOrder(review.orderId, { typed: { boxId: review.quoted.boxId, weightOz: review.quoted.weightOz, kind: "sandbox" } }) : { blocks: [] };
    }
    const [, verb, encoded] = /^(check|track|cancel|delete):([^:]+)$/.exec(input.action_id) ?? [];
    if (verb && encoded) {
      const orderId = decodeURIComponent(encoded), labelId = typeof input.value === "string" ? input.value : "";
      if (verb === "delete") {
        await store.deleteManual(orderId);
      } else if (verb === "check") {
        const { order } = await store.order(orderId), last = order.unconfirmed;
        // The package of the purchase being checked fills the form, should a replacement be needed.
        return act(orderId, async () => found(await store.check(orderId), order.version),
          last ? { typed: last, quoted: { allowed: [last.service], boxId: last.boxId, weightOz: last.weightOz, fingerprint: "" } } : {}, order.version);
      } else if (verb === "track") {
        return act(orderId, async () => ({ type: "info", message: await store.checkTracking(labelId) ? "Tracking updated." : "USPS has no scans for this label yet." }));
      } else {
        return act(orderId, async () => ({ type: "success", message: await store.cancel(labelId) ? "Label cancelled. USPS refunds the postage account within about 14 days." : "Label cancelled." }));
      }
    }
  }
  const cursor = input.type === "block_action" && input.action_id === "list" ? pageCursor(input.value) : undefined;
  return listPage(await pageOf(cursor, store.list), cursor !== undefined);
}

/** A form's short values as typed, to show again beside the reason it was refused. */
export function typedFields(values: Record<string, unknown>): Typed {
  return Object.fromEntries(Object.entries(values).flatMap(([name, value]) => {
    const kept = typeof value === "number" ? value : text(value, 300);
    return kept === undefined ? [] : [[name, kept]];
  }));
}
