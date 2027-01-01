import type { PluginContext } from "emdash/plugin";
import { NOT_ONE_LINE } from "./order.js";

/** Secret setting holding the store's own Pitney Bowes keys. EmDash encrypts it at rest. */
export const PITNEY_KEYS_SETTING = "pitney_keys";
/** Secret setting holding the random key that signs print links. Ship makes it the first time it needs one. */
const SIGNING_KEY_SETTING = "print_signing_key";
/** How long a print link opens its one label. */
const PRINT_LINK_SECONDS = 5 * 60;

/** Live postage is not available; it gets its own word here when it is. */
export type PitneyMode = "sandbox";
export interface PitneyKeys { mode: PitneyMode; apiKey: string; apiSecret: string; shipperId: string }
export type SavedKeys =
  | { state: "none"; revision: string | null }
  /** Something is saved, but not by the settings page, or it was changed since. */
  | { state: "invalid"; revision: string }
  | { state: "saved"; revision: string; keys: PitneyKeys };

const encoder = new TextEncoder();

export async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Ties the keys to each other and their mode, so a value swapped in by hand is refused before it is used. */
export const keyBinding = ({ mode, apiKey, apiSecret, shipperId }: PitneyKeys) =>
  sha256Hex(["pitney", mode, shipperId, apiKey, apiSecret].join("\n"));

export const isKeyText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200 && value === value.trim() && !NOT_ONE_LINE.test(value);

/** One settings read. */
export async function readPitneyKeys(settings: PluginContext["settings"]): Promise<SavedKeys> {
  const entry = await settings.getVersioned<string>(PITNEY_KEYS_SETTING);
  if (!entry || !entry.value) return { state: "none", revision: entry?.revision ?? null };
  const { revision } = entry;
  // A JSON.parse message can quote its input, so the error is dropped.
  let saved: Partial<PitneyKeys & { binding: string }> | null = null;
  try { saved = JSON.parse(entry.value); } catch { /* invalid below */ }
  if (saved?.mode !== "sandbox" || !isKeyText(saved.apiKey) || !isKeyText(saved.apiSecret) || !isKeyText(saved.shipperId)) return { state: "invalid", revision };
  const { mode, apiKey, apiSecret, shipperId } = saved;
  const keys = { mode, apiKey, apiSecret, shipperId };
  return saved.binding === await keyBinding(keys) ? { state: "saved", revision, keys } : { state: "invalid", revision };
}

/** False when someone else changed the keys since `revision` was read. */
export async function savePitneyKeys(settings: PluginContext["settings"], revision: string | null, keys: PitneyKeys): Promise<boolean> {
  return (await settings.compareAndSet(PITNEY_KEYS_SETTING, revision, JSON.stringify({ ...keys, binding: await keyBinding(keys) }))).applied;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromBase64url = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
const hmacKey = (secret: string, use: "sign" | "verify") =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);
const signed = (labelId: string, expires: string) => encoder.encode(`ship-print\n${labelId}\n${expires}`);

/** A token that opens one label's PDF for five minutes, without a sign-in. */
export async function printToken(settings: PluginContext["settings"], labelId: string): Promise<string> {
  let secret = await settings.get<string>(SIGNING_KEY_SETTING);
  if (!secret) {
    const made = base64url(crypto.getRandomValues(new Uint8Array(32)));
    // Two first prints at once must end up with the one key that was kept.
    secret = (await settings.compareAndSet(SIGNING_KEY_SETTING, null, made)).applied ? made : await settings.get<string>(SIGNING_KEY_SETTING);
    if (!secret) throw new Error("print signing key not kept");
  }
  const expires = String(Math.floor(Date.now() / 1000) + PRINT_LINK_SECONDS);
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), signed(labelId, expires));
  return `${labelId}.${expires}.${base64url(new Uint8Array(signature))}`;
}

/** The label a token opens. A malformed or expired one is refused before anything is read. */
export async function readPrintToken(settings: PluginContext["settings"], token: unknown): Promise<{ labelId: string } | "invalid" | "expired"> {
  const [, labelId, expires, signature] = (typeof token === "string" && /^(shp[a-z0-9]{22})\.(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(token)) || [];
  if (!labelId || !expires || !signature) return "invalid";
  if (Number(expires) <= Date.now() / 1000) return "expired";
  const secret = await settings.get<string>(SIGNING_KEY_SETTING);
  return secret && await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), fromBase64url(signature), signed(labelId, expires)) ? { labelId } : "invalid";
}
