import { ShipError } from "./errors.js";

/** Control characters, including C1 controls and the Unicode line and paragraph separators. */
export const NOT_ONE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** USPS's heaviest package. */
export const MAX_WEIGHT_OZ = 70 * 16;

export interface Address { name: string; company?: string; line1: string; line2?: string; city: string; region?: string; postalCode: string }
export interface Box { boxId: string; name: string; lengthIn: number; widthIn: number; heightIn: number; weightOz: number }
export interface OrderLine { name: string; quantity: number; weightOz: number | null; options: string | null }
/** One order version as Ship keeps it: only what a label and its page need. */
export interface ShipOrderRecord {
  orderId: string;
  number: number | null;
  version: number;
  status: "processing" | "completed";
  test: boolean;
  shipTo: Address;
  lines: OrderLine[];
}

type Fields = Record<string, unknown>;

function invalid(field: string, message: string): never {
  throw new ShipError("INVALID_ORDER", `${field}: ${message}`);
}

function object(value: unknown, field: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(field, "must be an object");
  return value as Fields;
}

function text(value: unknown, field: string, max = 200): string {
  // No line breaks or other control characters: these end up on labels.
  if (typeof value !== "string" || !value.trim() || value.length > max || NOT_ONE_LINE.test(value)) {
    invalid(field, `must be text of at most ${max} characters`);
  }
  return value;
}

const optionalText = (value: unknown, field: string): string | undefined =>
  value === undefined || value === null || value === "" ? undefined : text(value, field);

function whole(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) invalid(field, `must be a whole number from 1 to ${max}`);
  return value;
}

function line(value: unknown, index: number): OrderLine {
  const field = `lines[${index}]`;
  const entry = object(value, field);
  const weightOz = entry.weightOz ?? null;
  if (weightOz !== null && (typeof weightOz !== "number" || !Number.isFinite(weightOz) || weightOz <= 0 || weightOz > 100_000)) {
    invalid(`${field}.weightOz`, "must be a positive number of ounces");
  }
  // Only shown beside the item name: a missing or unusable one never stops a label.
  const options = typeof entry.options === "string" ? entry.options.trim() : "";
  return {
    name: text(entry.name, `${field}.name`), quantity: whole(entry.quantity, `${field}.quantity`, 1_000_000), weightOz,
    options: options && options.length <= 200 && !NOT_ONE_LINE.test(options) ? options : null,
  };
}

/**
 * Reads one order version from Commerce (docs/contracts/ship-sync-v1.md). Ship keeps the named
 * fields and drops the rest: the shopper's email, prices and payment details are never saved.
 * A record Ship can never use is refused; an address Ship can use but a label cannot (no state,
 * say) is kept and shown to the merchant instead.
 */
export function parseShipOrder(value: Fields): ShipOrderRecord {
  if (value.status !== "processing" && value.status !== "completed") invalid("status", "must be processing or completed");
  if (typeof value.test !== "boolean") invalid("test", "must be true or false");
  if (!Array.isArray(value.lines) || value.lines.length > 500) invalid("lines", "must be a list of at most 500 lines");
  const to = object(value.shipTo, "shipTo");
  if (text(to.country, "shipTo.country", 2).toUpperCase() !== "US") invalid("shipTo.country", "Ship labels US addresses only");
  const line2 = optionalText(to.line2, "shipTo.line2"), region = optionalText(to.region, "shipTo.region");
  return {
    orderId: text(value.orderId, "orderId"),
    number: value.number === null || value.number === undefined ? null : whole(value.number, "number", Number.MAX_SAFE_INTEGER),
    version: whole(value.version, "version", Number.MAX_SAFE_INTEGER),
    status: value.status, test: value.test,
    shipTo: {
      name: text(to.name, "shipTo.name"), line1: text(to.line1, "shipTo.line1"), ...(line2 ? { line2 } : {}),
      city: text(to.city, "shipTo.city"), ...(region ? { region } : {}), postalCode: text(to.postalCode, "shipTo.postalCode"),
    },
    lines: value.lines.map(line),
  };
}

/** The 50 states and DC: where a v1 domestic USPS label can go without customs forms. */
const STATES: Record<string, string> = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois",
  IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland",
  MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana",
  NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York",
  NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah",
  VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
};
const BY_NAME = new Map(Object.entries(STATES).map(([code, name]) => [name.toLowerCase(), code]));
/** Territories and military mail need customs forms, which v1 does not make. */
const CUSTOMS_REGIONS = new Set(["PR", "VI", "GU", "AS", "MP", "UM", "FM", "MH", "PW", "AA", "AE", "AP"]);
/**
 * The same places by ZIP code, whatever state the shopper typed: 006-009 Puerto Rico and the US Virgin Islands,
 * 090-098 military AE, 340 military AA, 962-966 military AP, 969 Guam, the Northern Mariana Islands, Palau,
 * Micronesia and the Marshall Islands, and 96799 American Samoa. Hawaii (967, 968) is a state.
 */
const CUSTOMS_ZIP = /^(?:00[6-9]|09[0-8]|340|96[2-69]|96799)/;

/** A label-ready US address, or why it is not one yet. */
export type LabelAddress =
  | { ok: true; name: string; company?: string; lines: string[]; city: string; state: string; zip: string }
  | { ok: false; problem: string };

function stateCode(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim().replace(/\.$/, "");
  const upper = trimmed.toUpperCase();
  if (STATES[upper] || CUSTOMS_REGIONS.has(upper)) return upper;
  return BY_NAME.get(trimmed.toLowerCase());
}

/** Checks an address for a domestic label. The merchant sees the problem. */
export function labelAddress(address: Address): LabelAddress {
  const state = stateCode(address.region);
  if (!state) return { ok: false, problem: "The address has no US state." };
  const zip = address.postalCode.trim().match(/^(\d{5})(?:-?(\d{4}))?$/);
  if (CUSTOMS_REGIONS.has(state) || zip && CUSTOMS_ZIP.test(zip[1]!)) {
    return { ok: false, problem: "US territories and military addresses need customs forms, which Ship does not make yet." };
  }
  if (!zip) return { ok: false, problem: "The ZIP code is not a 5 or 9 digit US ZIP code." };
  return {
    ok: true, name: address.name.trim(), ...(address.company ? { company: address.company } : {}), city: address.city.trim(), state,
    lines: [address.line1, address.line2].filter((value): value is string => Boolean(value?.trim())).map(value => value.trim()),
    zip: zip[2] ? `${zip[1]}-${zip[2]}` : zip[1]!,
  };
}

function formText(fields: Fields, key: string, label: string, max = 200, optional = false): string | undefined {
  const value = typeof fields[key] === "string" ? fields[key].trim() : "";
  if (!value) {
    if (optional) return undefined;
    throw new ShipError("INPUT", `${label} is required.`);
  }
  if (value.length > max || NOT_ONE_LINE.test(value)) throw new ShipError("INPUT", `${label} must be one line of at most ${max} characters.`);
  return value;
}

export function formNumber(fields: Fields, key: string, label: string, min: number, max: number): number {
  const raw = typeof fields[key] === "string" ? fields[key].trim() : fields[key];
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < min || value > max) throw new ShipError("INPUT", `${label} must be a number from ${min} to ${max}.`);
  return Math.round(value * 100) / 100;
}

/** A typed U.S. address a label can use, with its state code and ZIP code tidied. */
export function formAddress(fields: Fields): Address {
  const company = formText(fields, "company", "Company", 200, true), line2 = formText(fields, "line2", "Address line 2", 200, true);
  const address: Address = {
    name: formText(fields, "name", "Name")!, ...(company ? { company } : {}), line1: formText(fields, "line1", "Address")!, ...(line2 ? { line2 } : {}),
    city: formText(fields, "city", "City")!, region: formText(fields, "region", "State")!, postalCode: formText(fields, "postalCode", "ZIP code", 20)!,
  };
  const checked = labelAddress(address);
  if (!checked.ok) throw new ShipError("INPUT", checked.problem);
  return { ...address, region: checked.state, postalCode: checked.zip };
}

const side = (fields: Fields, key: string, label: string) => formNumber(fields, key, `${label} (in)`, 0.1, 108);

export function formBox(fields: Fields, boxId: string): Box {
  return {
    boxId, name: formText(fields, "name", "Box name", 60)!, ...formSize(fields),
    weightOz: formNumber(fields, "weightOz", "Empty box weight (oz)", 0, MAX_WEIGHT_OZ),
  };
}

export const formSize = (fields: Fields) =>
  ({ lengthIn: side(fields, "lengthIn", "Length"), widthIn: side(fields, "widthIn", "Width"), heightIn: side(fields, "heightIn", "Height") });
