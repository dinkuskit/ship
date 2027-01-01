import type { Block, BlockResponse } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";
import { typedFields, type Interaction } from "./admin.js";
import { ShipError } from "./errors.js";
import { isKeyText, PITNEY_KEYS_SETTING, readPitneyKeys, savePitneyKeys, type PitneyKeys } from "./keys.js";
import { formAddress, formBox } from "./order.js";
import { addressFields, banner, context, field, header, pageLink, SHIPMENTS_PATH, sizeFields, weight, type Toast, type Typed } from "./pages.js";
import { pitney } from "./pitney.js";
import type { ShipStore } from "./store.js";

type Form = "pitney" | "ship-from" | "boxes";
interface View { failure?: { form: Form; message: string }; typed?: Typed; editing?: string }

/** The Shipping settings page: the store's Pitney Bowes keys, ship-from address and box sizes, and what is still missing. */
async function settingsPage(ctx: PluginContext, store: ShipStore, view: View = {}, toast?: Toast): Promise<BlockResponse> {
  const [saved, config] = await Promise.all([readPitneyKeys(ctx.settings), store.readConfig()]);
  const connected = saved.state === "saved", { shipFrom, boxes } = config;
  // Keep the reason beside the submitted form, including on a long mobile page.
  const failed = (form: Form): Block[] => view.failure?.form === form ? [{ ...banner("error", "Not saved", view.failure.message), block_id: `error:${form}` }] : [];
  const typedIn = (form: Form): Typed | undefined => view.failure?.form === form ? view.typed : undefined;
  const missing = [...(connected ? [] : ["Pitney Bowes keys"]), ...(shipFrom ? [] : ["a ship-from address"]), ...(boxes.length ? [] : ["a box size"])];
  const editing = boxes.find(box => box.boxId === view.editing), box: Typed = typedIn("boxes") ?? { ...(editing ?? { weightOz: 0 }) };

  const blocks: Block[] = [header("Shipping settings"),
    missing.length
      ? banner("alert", "Setup not finished", `Still needed: ${missing.join(", ")}.${connected || !shipFrom || !boxes.length ? "" : " Practice labels work without the keys."}${boxes.length ? "" : " A manual shipment brings its own size."}`)
      : banner("default", "Ready for sandbox labels", "Ship can price, buy, print, track and cancel Pitney Bowes sandbox labels. Live postage is not available yet."),

    header("Pitney Bowes sandbox"),
    ...(saved.state === "invalid" ? [banner("error", "The saved keys can't be used", "They were changed outside this page, so Ship won't use them. Enter them again.")] : []),
    context(connected ? "Connected. The key and secret are encrypted and never shown again. Leave them empty to keep them."
      : "Use your own Pitney Bowes developer account. Your store talks to Pitney Bowes directly, and sandbox labels are never charged."),
    { type: "form", block_id: "pitney", fields: [
      { type: "secret_input", action_id: "apiKey", label: "API key", has_value: connected },
      { type: "secret_input", action_id: "apiSecret", label: "API secret", has_value: connected },
      field("shipperId", "Shipper ID", typedIn("pitney")?.shipperId ?? (connected ? saved.keys.shipperId : undefined)),
    ], submit: { label: connected ? "Save and test keys" : "Connect Pitney Bowes", action_id: "save:pitney" } }, ...failed("pitney"),
    ...(saved.state === "none" ? [] : [{ type: "actions" as const, elements: [
      ...(connected ? [{ type: "button" as const, label: "Test connection", action_id: "test_pitney" }] : []),
      { type: "button" as const, label: "Remove keys", action_id: "remove_pitney", style: "danger" as const,
        confirm: { title: "Remove the Pitney Bowes keys?", text: "Ship stops buying, tracking and cancelling sandbox labels until you save keys again. If a purchase or a cancellation is still unconfirmed, settle it first: Ship can only check it with this same account.", confirm: "Remove", deny: "Keep", style: "danger" as const } },
    ] }]),
    { type: "divider" },

    header("Ship from"), context("The U.S. return address printed on every label."),
    { type: "form", block_id: "ship-from", fields: addressFields(typedIn("ship-from") ?? { ...shipFrom }), submit: { label: "Save ship-from address", action_id: "save:ship-from" } },
    ...failed("ship-from"), { type: "divider" },

    header("Box sizes"), { type: "table", page_action_id: "boxes", empty_text: "No box sizes yet. Labels for orders need at least one.",
      columns: [{ key: "name", label: "Name" }, { key: "size", label: "Size" }, { key: "empty", label: "Empty weight" }, { key: "edit", label: "", format: "element" }, { key: "remove", label: "", format: "element" }],
      rows: boxes.map(({ boxId, name, lengthIn, widthIn, heightIn, weightOz }) => ({ name, size: `${lengthIn} × ${widthIn} × ${heightIn} in`, empty: weight(weightOz),
        edit: { type: "button", label: "Edit", action_id: "edit_box", value: boxId },
        remove: { type: "button", label: "Remove", action_id: "remove_box", value: boxId,
          confirm: { title: `Remove ${name}?`, text: "Labels already bought in this box stay as they are.", confirm: "Remove", deny: "Keep", style: "danger" } } })) },
    // A new block_id per box: EmDash keeps what was typed in a form it already drew.
    { type: "form", block_id: `boxes-${editing?.boxId ?? "new"}`, fields: [
      field("name", "Box name", box.name, "Small mailer"), ...sizeFields(box), field("weightOz", "Empty weight (oz)", box.weightOz),
    ], submit: { label: editing ? `Save ${editing.name}` : "Add box size", action_id: editing ? `save:boxes:${editing.boxId}` : "save:boxes" } }, ...failed("boxes"),
    { type: "actions", elements: [...(editing ? [{ type: "button" as const, label: "Stop editing", action_id: "settings" }] : []), pageLink("Shipments", SHIPMENTS_PATH)] },
  ];
  return { blocks, ...(toast ? { toast } : {}) };
}

/** Proves the keys with Pitney Bowes, then saves them. An empty key or secret keeps the saved one. */
async function saveKeys(ctx: PluginContext, values: Record<string, unknown>): Promise<void> {
  const saved = await readPitneyKeys(ctx.settings), current = saved.state === "saved" ? saved.keys : null;
  const typed = (name: "apiKey" | "apiSecret" | "shipperId") => (typeof values[name] === "string" ? values[name].trim() : "") || current?.[name];
  const keys = { mode: "sandbox", apiKey: typed("apiKey"), apiSecret: typed("apiSecret"), shipperId: typed("shipperId") };
  if (!isKeyText(keys.apiKey) || !isKeyText(keys.apiSecret) || !isKeyText(keys.shipperId)) {
    throw new ShipError("INPUT", "Enter the API key, API secret and Shipper ID of your Pitney Bowes sandbox account, each on one line.");
  }
  await pitney(ctx, keys as PitneyKeys).check();
  if (!(await savePitneyKeys(ctx.settings, saved.revision, keys as PitneyKeys))) throw new ShipError("BUSY", "Someone else changed these keys. Nothing was saved. Look at the current settings, then try again.");
  // A pass signed in with the old keys must not outlive them.
  if (current && (current.apiKey !== keys.apiKey || current.apiSecret !== keys.apiSecret || current.shipperId !== keys.shipperId)) await pitney(ctx, current).forget();
}

/** The Shipping settings page's presses. Administrators only: the page decides whose account buys postage. */
export async function settingsAdmin(input: Interaction, isAdmin: boolean, ctx: PluginContext, store: ShipStore): Promise<BlockResponse> {
  if (!isAdmin) {
    return { blocks: [header("Shipping settings"), banner("default", "Shipping settings are for Administrators", "Ask an Administrator of this site to change the Pitney Bowes keys, ship-from address or box sizes."),
      { type: "actions", elements: [pageLink("Shipments", SHIPMENTS_PATH)] }] };
  }
  const done = (message: string) => settingsPage(ctx, store, {}, { type: "success", message });
  if (input.type === "form_submit") {
    const [, name, boxId] = /^save:(pitney|ship-from|boxes)(?::([A-Za-z0-9_-]{1,60}))?$/.exec(input.action_id) ?? [];
    if (!name) return { blocks: [] };
    const form = name as Form, { values } = input;
    try {
      if (form === "pitney") {
        await saveKeys(ctx, values);
        return await done("Pitney Bowes accepted these keys.");
      }
      if (form === "ship-from") {
        const shipFrom = formAddress(values);
        await store.changeConfig(config => ({ ...config, shipFrom }));
        return await done("Ship-from address saved.");
      }
      const box = formBox(values, boxId ?? `box_${crypto.randomUUID()}`);
      await store.changeConfig(config => {
        if (!boxId) return { ...config, boxes: [...config.boxes, box] };
        if (!config.boxes.some(saved => saved.boxId === boxId)) throw new ShipError("INPUT", "That box was removed meanwhile. Add it as a new one.");
        return { ...config, boxes: config.boxes.map(saved => saved.boxId === boxId ? box : saved) };
      });
      return await done(boxId ? "Box size saved." : "Box size added.");
    } catch (error) {
      if (!(error instanceof ShipError)) throw error;
      // The page keeps what was typed, never a key or secret.
      const { apiKey: _key, apiSecret: _secret, ...typed } = typedFields(values);
      return settingsPage(ctx, store, { failure: { form, message: error.message }, typed, editing: boxId });
    }
  }
  if (input.type === "block_action") {
    const { action_id: action, value } = input;
    if (action === "edit_box" && typeof value === "string") return settingsPage(ctx, store, { editing: value });
    if (action === "remove_box" && typeof value === "string") {
      await store.changeConfig(config => ({ ...config, boxes: config.boxes.filter(box => box.boxId !== value) }));
      return done("Box size removed.");
    }
    if (action === "test_pitney" || action === "remove_pitney") {
      const saved = await readPitneyKeys(ctx.settings);
      if (action === "remove_pitney" && saved.state !== "none") {
        if (!(await ctx.settings.compareAndDelete(PITNEY_KEYS_SETTING, saved.revision)).applied) return settingsPage(ctx, store, { failure: { form: "pitney", message: "Someone else changed these keys. Nothing was removed." } });
        if (saved.state === "saved") await pitney(ctx, saved.keys).forget();
        return done("Pitney Bowes keys removed.");
      }
      if (action === "test_pitney" && saved.state === "saved") {
        try {
          await pitney(ctx, saved.keys).check();
        } catch (error) {
          if (!(error instanceof ShipError)) throw error;
          return settingsPage(ctx, store, {}, { type: "error", message: error.message });
        }
        return done("Pitney Bowes accepted the saved keys.");
      }
    }
  }
  return settingsPage(ctx, store);
}
