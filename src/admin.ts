import type { BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import {
  boxDimensions, connectPage, finishPage, labelHistoryPage, listPage, pageStart, pendingPage, unconfirmedPage, MAX_WEIGHT_OZ, money, orderPage, problemPage, SERVICES, SETTINGS_PATH, weight,
  type OrderView, type Toast,
} from "./pages.js";
import { settingsAdmin } from "./settings.js";
import { cancelConnect, connectedTo, connectionState, finishSetup, startConnect, type ConnectView } from "./connect.js";
import { adminPageFrom, adminUserFrom, labelAttemptIdFrom, quoteIdFrom, ship, ShipError, type Label, type LabelRequest, type Prices, type Ship, type ShipOrder } from "./ship.js";

/** EmDash's Editor role; Administrators are above it. Lower roles never see Shipping. */
const EDITOR = 40;
/** Only an Administrator connects the plugin to DinkusKit.com (store-connect-flow-081). */
const ADMIN = 50;

/** `page` is the plugin page the press came from, as EmDash names it: "/shipping" or "/shipping-settings". */
export interface Action { type: "block_action"; action_id: string; value?: unknown; page?: string }
export interface Submit { type: "form_submit"; action_id: string; values: Record<string, unknown>; page?: string }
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

/** `verb:<version>:<encoded order id>[:<draft>]` from an order action. */
function target(actionId: string): { version: number; orderId: string; detail?: string } | null {
  const [, version, encoded, detail] = actionId.split(":", 4);
  if (!version || !encoded || !/^\d{1,15}$/.test(version)) return null;
  try {
    return { version: Number(version), orderId: decodeURIComponent(encoded), detail };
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
  const kind = text(values.kind);
  return { boxId: text(values.boxId), weightOz: Number.isFinite(weightOz) ? weightOz : undefined,
    service: text(values.service), kind, replace: values.replace === true, sandboxService: text(values.sandboxService),
    labelAttemptId: labelAttemptIdFrom(values.labelAttemptId) };
}

function fields(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function actionDraft(detail: string | undefined): Record<string, unknown> | null {
  if (!detail || detail.length > 2400) return null;
  try { return fields(JSON.parse(decodeURIComponent(detail))); } catch { return null; }
}

/** Rehydrate the displayed rates for a service selection. These are never purchase prices. */
function reviewedPrices(value: unknown): OrderView["prices"] {
  const record = fields(value);
  if (!record) return undefined;
  return Object.fromEntries(Object.keys(SERVICES).flatMap(service => {
    const price = record[service];
    return typeof price === "number" && Number.isSafeInteger(price) && price >= 0 ? [[service, price]] : [];
  }));
}

/** Check the draft before asking Ship for prices or a label. */
function labelRequest(version: number, typed: NonNullable<OrderView["typed"]>, by: string, buyAgain = false): LabelRequest {
  const { boxId, weightOz, service, kind } = typed;
  if (!boxId) throw new ShipError("INPUT", "Pick a box.");
  if (weightOz === undefined || weightOz < 0.1 || weightOz > MAX_WEIGHT_OZ) throw new ShipError("INPUT", `Enter the package weight in ounces, from 0.1 to ${MAX_WEIGHT_OZ} (70 lb).`);
  if (service !== undefined && !Object.hasOwn(SERVICES, service)) throw new ShipError("INPUT", "Pick a USPS service.");
  return { version, boxId, weightOz, by, ...(service ? { service: service as LabelRequest["service"] } : {}),
    ...(kind === "practice" ? { kind: "practice" as const } : {}),
    ...(buyAgain ? { buyAgain: true as const, labelAttemptId: typed.labelAttemptId } : {}) };
}

/** The order as Ship has it right now, with a fresh five-minute print link when it has a live label. */
async function openOrder(hosted: Ship, orderId: string, extra: Partial<OrderView> = {}, toast?: Toast | ((order: ShipOrder) => Toast)): Promise<BlockResponse> {
  return showOrder(hosted, await hosted.order(orderId), extra, toast);
}

async function showOrder(hosted: Ship, { order, settings }: Awaited<ReturnType<Ship["order"]>>, extra: Partial<OrderView>, toast?: Toast | ((order: ShipOrder) => Toast)): Promise<BlockResponse> {
  if (typeof toast === "function") toast = toast(order);
  let printUrl: string | undefined;
  if (order.label) {
    try { printUrl = (await hosted.printLink(order.label.labelId)).url; } catch { /* the page says to open the order again */ }
  }
  return orderPage({ order, settings, siteId: hosted.siteId, printUrl, ...extra }, toast);
}

function foundLabelMessage(label: Label, version: number): string {
  return label.version !== version
    ? `Label found for ${label.version < version ? "an earlier" : "a different"} order revision. Check the label history before shipping. Tracking ${label.tracking}.`
    : `Label found. Tracking ${label.tracking}.`;
}

/** A refusal while on an order's page keeps the page, with Ship's reason and what was typed. */
async function refused(hosted: Ship, orderId: string, error: ShipError, typed: OrderView["typed"], historyFrom: OrderView["historyFrom"], labelInputError?: OrderView["labelInputError"]): Promise<BlockResponse> {
  if (error.code === "RECONNECT") throw error;
  if (error.code === "NOT_FOUND") return problemPage(hosted.siteId, "Order not at Ship", error.message);
  try {
    const recheck = error.code === "LABEL_ACCOUNT_CHANGED" || error.code === "LABEL_ACCOUNT_UNVERIFIED" || error.code === "LABEL_ATTEMPT_CHANGED";
    const current = await hosted.order(orderId);
    const completed = current.order.status === "completed";
    const checkOnly = typed?.replace && (recheck || completed ||
      ["NETWORK", "PITNEY_BOWES_UNAVAILABLE", "PITNEY_BOWES_REFUSED", "LABEL_IN_PROGRESS", "QUOTE_UNAVAILABLE"].includes(error.code));
    const draft = checkOnly ? { ...typed, replace: false, labelAttemptId: undefined } : typed;
    const failure = completed && typed?.replace && error.code === "ORDER_CHANGED"
      ? "Commerce completed this order. You can still check the original purchase." : error.message;
    return await showOrder(hosted, current, { failure, typed: draft, labelInputError, historyFrom });
  } catch (again) {
    return problemPage(hosted.siteId, "Ship could not be used", again instanceof ShipError ? again.message : error.message);
  }
}

/**
 * The Shipping page's one private route. EmDash lets only Editors and Administrators
 * in (content:edit_any); the check here is the belt to that permission's braces.
 */
export async function shippingAdmin(route: SandboxedRouteContext, ctx: PluginContext): Promise<BlockResponse> {
  const user = route.user;
  if (route.ui?.surface !== "admin-page" || typeof user?.role !== "number" || user.role < EDITOR) {
    return { blocks: [{ type: "banner", variant: "error", title: "Shipping is for Editors and Administrators", description: "Ask an Administrator of this site to buy or print labels." }] };
  }
  const parsed = interaction(route.input);
  if (!parsed) return { blocks: [] };
  const isAdmin = user.role >= ADMIN;
  if (parsed.page === SETTINGS_PATH) return settingsAdmin(parsed, isAdmin, route, ctx);
  let input = parsed, historyFrom: OrderView["historyFrom"];
  if (parsed.type !== "page_load" && parsed.action_id.startsWith("history-order:")) {
    const wrapped = /^history-order:([^:]*):(open|(?:prices|buy|cancel|package|review|check-label):.+)$/.exec(parsed.action_id);
    if (!wrapped) return { blocks: [] };
    try { historyFrom = decodeURIComponent(wrapped[1]!) || null; } catch { return { blocks: [] }; }
    if (historyFrom !== null && historyCursor({ cursor: historyFrom }) === null) return { blocks: [] };
    input = { ...parsed, action_id: wrapped[2]! };
  }
  const connect = input.type === "block_action" && ["connect", "finish_setup", "check", "cancel_connect"].includes(input.action_id) ? input.action_id : null;
  let settings: ConnectView;
  try {
    settings = connect === "connect" && isAdmin ? await startConnect(ctx)
      : connect === "finish_setup" && isAdmin ? await finishSetup(ctx)
      : connect === "cancel_connect" && isAdmin ? await cancelConnect(ctx)
      : await connectionState(ctx, connect === "check");
  } catch (error) {
    ctx.log.error("Connect failed", { message: error instanceof Error ? error.message : String(error) });
    return connectPage(isAdmin, "Connect could not finish. Try again in a moment.");
  }
  if (settings.state === "pending") return pendingPage(settings.verificationUri, settings.checked);
  if (settings.state === "finish_unconfirmed") return unconfirmedPage(isAdmin, settings.checked);
  if (settings.state === "disconnected") return connectPage(isAdmin, settings.failure);
  if (settings.state === "finish_setup") return finishPage(isAdmin, settings.retry);
  const hosted = ship(ctx, settings.siteId, settings.key, adminPageFrom(route.request?.url), adminUserFrom(user.email));
  const by = typeof user.email === "string" && user.email ? user.email : user.id;
  try {
    if (input.type === "block_action" && input.action_id === "open" && typeof input.value === "string") return await openOrder(hosted, input.value, { historyFrom });
    if (input.type === "block_action" && input.action_id === "history") {
      const before = historyCursor(input.value);
      try {
        return labelHistoryPage(hosted.siteId, await hosted.labels(before), before);
      } catch (error) {
        // Until ship.dinkuskit.com has the label history route, Ship's own page lists them.
        if (error instanceof ShipError && error.status === 404) return problemPage(hosted.siteId, "Label history is on Ship's page for now", "Ship has not been updated to list labels here yet. Open Ship to see every label.");
        throw error;
      }
    }
    if (input.type === "block_action" && input.action_id.startsWith("cancel:") && typeof input.value === "string") {
      const orderId = decodeURIComponent(input.action_id.slice("cancel:".length));
      try {
        const cancelled = await hosted.cancel(input.value);
        // Ship records a refund for sandbox labels too; only a live label's postage comes back.
        const live = (order: ShipOrder) => cancelled.refund !== null && order.labels.some(label => label.labelId === cancelled.labelId && !label.test);
        return await openOrder(hosted, orderId, { historyFrom }, order => ({ type: "success", message: live(order) ? "Label cancelled. USPS refunds the postage account within about 14 days." : "Label cancelled." }));
      } catch (error) {
        if (error instanceof ShipError) return await refused(hosted, orderId, error, undefined, historyFrom);
        throw error;
      }
    }
    if (input.type === "block_action" && input.action_id.startsWith("check-label:")) {
      const found = target(input.action_id);
      if (!found) return { blocks: [] };
      const typed = labelDraft(fields(input.value) ?? {});
      const attempt = typed.labelAttemptId;
      if (!attempt) return await openOrder(hosted, found.orderId, { failure: "The last label purchase changed. Check it from the current order.", historyFrom });
      try {
        const label = await hosted.checkLabel(found.orderId, found.version, attempt);
        return await openOrder(hosted, found.orderId, { historyFrom }, current => ({ type: "success", message: foundLabelMessage(label, current.version) }));
      } catch (error) {
        if (!(error instanceof ShipError) || error.code === "RECONNECT") throw error;
        const current = await hosted.order(found.orderId);
        if (current.order.version !== found.version || error.code === "LABEL_ATTEMPT_CHANGED" || error.code === "ALREADY_LABELED") {
          return await showOrder(hosted, current, { failure: current.order.version !== found.version ? "The order changed in Commerce. Review the current details." : error.message, historyFrom });
        }
        if (error.code === "CHECK_PITNEY_BOWES" && current.order.status === "processing" && current.order.labelAttemptId === attempt) {
          return await showOrder(hosted, current, { failure: error.message, typed: { ...typed, replace: true }, historyFrom });
        }
        return await showOrder(hosted, current, {
          failure: error.status === 404 ? "Ship cannot check labels from this screen yet. Open in Ship to check the purchase." : error.message,
          checkLabel: error.status === 404 ? "hosted" : "available", typed, historyFrom,
        });
      }
    }
    if (input.type === "block_action" && input.action_id.startsWith("package:")) {
      const found = target(input.action_id), values = fields(input.value);
      if (!found || !values) return { blocks: [] };
      return await openOrder(hosted, found.orderId, { typed: labelDraft(values), historyFrom });
    }
    if (input.type !== "page_load" && input.action_id.startsWith("review:")) {
      const found = target(input.action_id);
      if (!found) return { blocks: [] };
      const draft = actionDraft(found.detail);
      if (!draft) return { blocks: [] };
      const submitted = input.type === "form_submit" ? input.values : null;
      const typed = labelDraft(submitted ? { ...draft, service: submitted.service } : draft);
      const { kind, service } = typed;
      const next = submitted?.next;
      if (next === "prices") return await openOrder(hosted, found.orderId, { typed: { ...typed, kind: undefined }, historyFrom });
      const prices = reviewedPrices(draft.prices);
      const review = { reviewVersion: found.version, reviewDimensions: text(draft.dimensions), quoteId: quoteIdFrom(draft.quoteId), historyFrom };
      if (next === "practice") {
        return await openOrder(hosted, found.orderId, { ...review, typed: { ...typed, kind: "practice", service: undefined, sandboxService: service } });
      }
      if (!service || !Object.hasOwn(SERVICES, service) || kind !== "practice" && (!review.quoteId || prices?.[service as keyof Prices] === undefined)) return { blocks: [] };
      return await openOrder(hosted, found.orderId, { ...review, typed, prices, confirmLabel: submitted !== null });
    }
    if (input.type === "form_submit" || input.type === "block_action" && input.action_id.startsWith("buy:")) {
      const found = target(input.action_id);
      if (!found) return { blocks: [] };
      const quote = input.type === "form_submit" && input.action_id.startsWith("prices:");
      const buy = input.action_id.startsWith("buy:");
      if (!quote && !buy) return { blocks: [] };
      const values = input.type === "block_action" ? fields(input.value) : quote ? input.values : actionDraft(found.detail);
      if (!values) return buy ? await openOrder(hosted, found.orderId, { historyFrom }) : { blocks: [] };
      const typed = labelDraft(values);
      const options = quote ? (found.detail ?? "").split(",") : [];
      const openedForPractice = options.includes("practice");
      if (quote) {
        typed.replace = options.includes("replace");
        typed.labelAttemptId = options.map(labelAttemptIdFrom).find(Boolean);
        const preferred = options.find(option => Object.hasOwn(SERVICES, option));
        // The preferred rate is for sandbox pricing, even if the form now offers only practice labels.
        if (openedForPractice) typed.kind = "practice";
        typed.service = typed.kind === "practice" ? undefined : preferred;
        if (typed.kind === "practice") typed.sandboxService = preferred;
      }
      const approveReplacement = buy && typed.replace === true && typed.kind !== "practice"
        && input.type === "form_submit" && input.values.buyAgain === true;
      let request: LabelRequest;
      try {
        request = labelRequest(found.version, typed, by, approveReplacement);
      } catch (error) {
        if (!(error instanceof ShipError)) throw error;
        const rawWeight = values.weightOz;
        return await refused(hosted, found.orderId, error, typed, historyFrom, {
          // Text fields have no length cap in Block Kit. Reflect a bounded draft,
          // or leave it blank rather than replacing an oversized paste with a weight.
          weight: typeof rawWeight === "string" ? text(rawWeight) ?? "" : undefined,
        });
      }
      try {
        const current = await hosted.order(found.orderId);
        const { order, settings } = current;
        if (typed.replace && (!typed.labelAttemptId || typed.labelAttemptId !== order.labelAttemptId)) {
          return await showOrder(hosted, current, { failure: "The last label purchase changed. Check it from the current order.", historyFrom });
        }
        if (order.label || order.status !== "processing" || order.addressProblem || order.labelCheckRequired && !typed.replace) {
          return await showOrder(hosted, current, { historyFrom });
        }
        const box = settings.boxes.find(box => box.boxId === request.boxId);
        const dimensions = box && boxDimensions(box);
        const practiceOnly = order.test && !settings.testSandbox;
        const practice = order.test && (practiceOnly || request.kind === "practice");
        const review = { reviewVersion: found.version, reviewDimensions: dimensions, quoteId: quoteIdFrom(values.quoteId), historyFrom };
        const stale = () => orderPage({ order, settings, siteId: hosted.siteId, typed, historyFrom, reviewVersion: found.version });
        // Capture the box before requesting rates, then re-read when displaying them.
        // Commerce's order revision does not track changes to Ship settings.
        if (order.version !== found.version || !box) return stale();
        if (quote) {
          if (practice) {
            return orderPage({ order, settings, siteId: hosted.siteId, ...review,
              typed: { ...typed, kind: "practice", sandboxService: typed.sandboxService ?? typed.service, service: undefined } });
          }
          const { prices, quoteId } = await hosted.prices(found.orderId, request);
          const issued = quoteIdFrom(quoteId);
          if (!issued) throw new ShipError("QUOTE_UNAVAILABLE", "Ship could not confirm these rates for purchase. Open in Ship to review and buy a label.");
          return await openOrder(hosted, found.orderId, { ...review, quoteId: issued, prices, typed });
        }
        if (dimensions !== text(values.dimensions) || practice !== (request.kind === "practice") || !request.service) return stale();
        if (!practice && !review.quoteId) throw new ShipError("QUOTE_CHANGED", "Check prices again before buying a label.");
        if (practice) request.reviewedDimensions = dimensions;
        else request.quoteId = review.quoteId;
        if (!practice && typed.replace && !approveReplacement) {
          const prices = reviewedPrices(values.prices);
          return orderPage({ order, settings, siteId: hosted.siteId, ...review, typed, prices, confirmLabel: true,
            failure: "Tick Buy a new label to approve the replacement." });
        }
        const { label, disposition } = await hosted.buy(found.orderId, request);
        return await openOrder(hosted, found.orderId, { historyFrom }, latest => {
          // A carrier lookup can recover a different package even on the same order revision.
          const version = label.version !== latest.version ? latest.version : found.version;
          const message = disposition === "recovered"
            ? `${foundLabelMessage(label, version)} No new label bought. ${SERVICES[label.service]} · ${label.box.name} · ${weight(label.weightOz)}.`
            : label.version !== version ? foundLabelMessage(label, version) : label.practice ? "Practice label made."
            : `Label bought${label.priceCents === null ? "" : `, ${money(label.priceCents)}${label.test ? " sandbox" : ""}`}. Tracking ${label.tracking}.`;
          return { type: "success", message };
        });
      } catch (error) {
        if (error instanceof ShipError && buy && error.code === "PITNEY_BOWES_NO_ANSWER") {
          const current = await hosted.order(found.orderId);
          return await showOrder(hosted, current, {
            failure: "Pitney Bowes did not confirm the purchase. Check whether it made the label before buying another.",
            checkLabel: current.order.labelAttemptId ? "available" : "hosted", typed: { ...typed, replace: false }, historyFrom,
          });
        }
        if (error instanceof ShipError) return await refused(hosted, found.orderId, error, typed, historyFrom);
        throw error;
      }
    }
    // The connected-to line is read beside the list; if it fails the list shows without it.
    const [list, shared] = await Promise.all([hosted.orders(), connectedTo(ctx, settings.siteId, settings.key)]);
    // Commerce's "Create shipping label" button went to Ship's own order page, which sent the owner here: open that order.
    if (list.open) return await openOrder(hosted, list.open);
    const from = input.type === "block_action" && input.action_id === "list" ? pageStart(input.value) : 0;
    return listPage(hosted.siteId, list.orders, list.settings, undefined, from, shared);
  } catch (error) {
    if (error instanceof ShipError) {
      if (error.code === "RECONNECT") return connectPage(isAdmin, error.message);
      return error.code === "PASS" || error.code === "NETWORK"
        ? problemPage(hosted.siteId, error.code === "PASS" ? "DinkusKit.com did not sign a pass" : "Ship could not be reached", error.message)
        : problemPage(hosted.siteId, "Ship could not be used", error.message);
    }
    ctx.log.error("Shipping page failed", { message: error instanceof Error ? error.message : String(error) });
    return problemPage(hosted.siteId, "Something went wrong", "The Shipping page could not finish that. Try again, or open Ship's own page.");
  }
}

/** Load more on the label history sends the previous page's `next`; anything else starts at the newest. */
function historyCursor(value: unknown): string | null {
  const cursor = typeof value === "object" && value !== null ? (value as { cursor?: unknown }).cursor : undefined;
  return typeof cursor === "string" && cursor.length > 0 && cursor.length <= 200 ? cursor : null;
}

