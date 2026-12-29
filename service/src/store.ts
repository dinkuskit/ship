import { assertOrder, assertSite, assertTuple, isMultiTenant, isolation, servesStore, tuple } from "./isolation.js";
import { DurableObject } from "cloudflare:workers";
import { ok, ServiceError, toOutcome, type Outcome } from "./errors.js";
import { labelAddress, type LabelAddress } from "./address.js";
import { NOT_ONE_LINE, parseShipOrder, type ShipOrder } from "./order.js";
import { authorizeMerchant, buy, downloadPdf, findPurchase, newTransactionId, PitneyError, pitneyConfig, PURCHASE_LOOKUP_WINDOW_MS, quote, reprintShipment, voidLabel, type PbConfig, type PbLabel, type PbReprintDocument, type PbShipment } from "./pitney.js";
import { practiceLabelPdf } from "./practice-pdf.js";
import { DEFAULT_FROM, shippedEmail } from "./shipped-email.js";
import { GRACE_SECONDS, REFRESH_SECONDS } from "./session.js";
import type { Delivery } from "./delivery.js";
import { trackingIndex } from "./tracking.js";

/** At most this many labels per call; the Ship plugin's sync route asks for fewer with `?limit=`. */
export const LABELS_PER_LIST = 100;

const EVENT_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** USPS services the owner can pick; Ground Advantage is the default (order-and-shipping-decisions answer 11). */
export const SERVICES = { GA: "USPS Ground Advantage", PM: "USPS Priority Mail", EM: "USPS Priority Mail Express" } as const;
export type ServiceCode = keyof typeof SERVICES;
/** USPS's heaviest package. */
export const MAX_WEIGHT_OZ = 70 * 16;
const MAX_BOXES = 50;

export interface ShipFrom { name: string; company?: string; line1: string; line2?: string; city: string; region: string; postalCode: string }
export interface Box { boxId: string; name: string; lengthIn: number; widthIn: number; heightIn: number; weightOz: number }
/** A label as the owner's pages show it; the PDF is fetched separately. */
export interface Label {
  labelId: string; orderId: string; version: number; test: boolean; service: ServiceCode; box: Box; weightOz: number;
  /**
   * `bought`, `cancelled`, or `cancel_pending`: Ship asked Pitney Bowes to void the label but
   * got no confirmed answer (ship#119), so the label may already be voided. Its tracking is
   * held back from Commerce until Checking the cancellation resolves it one way or the other.
   */
  carrier: string; tracking: string; status: "bought" | "cancelled" | "cancel_pending"; createdBy: string; createdAt: string; cancelledAt: string | null;
  /** A free practice PDF made by Ship itself, never sent to Pitney Bowes. */
  practice: boolean;
  /** What Pitney Bowes charged (nothing is charged in its sandbox); null for practice labels. */
  priceCents: number | null;
  /** PB's refund state after a cancel ("INITIATED" or "APPROVED"); null otherwise. */
  refund: string | null;
  /** Where the carrier says a live label is (ship-tracking-001); null until its first scan, and always for sandbox and practice labels. */
  delivery: Delivery | null;
}
export interface Settings {
  shipFrom: ShipFrom | null; boxes: Box[]; storeName: string | null; replyTo: string | null;
  /** Whether Ship can buy labels from Pitney Bowes. */
  postageConnected: boolean;
  /** The store owner's own PB postage account, which pays for real orders' labels; null until they connect it. */
  postageAccount: PostageAccount | null;
  /** DinkusKit's PB developer id for the owner's sign-up link; null while Ship cannot connect owners' accounts. */
  signupDeveloperId: string | null;
  /** Whether TEST orders get free Pitney Bowes sandbox labels instead of practice labels. */
  testSandbox: boolean;
}
export type Quotes = Partial<Record<ServiceCode, number | null>>;
/** The owner's PB postage account as Ship keeps it: never their PB password. */
export interface PostageAccount {
  shipperId: string; company: string | null; email: string | null;
  /** The last four characters of PB's postage account number, for the owner to recognize it. */
  accountEnding: string | null;
  connectedBy: string; connectedAt: string;
}

/** A Pitney Bowes purchase Ship sent and has not finished recording. */
export type PurchaseState = "pending" | "unknown";
type Purchase = { transaction_id: string; order_id: string; version: number; test: number; service: string; box: string; weight_oz: number; state: PurchaseState; created_by: string; created_at: number; retry_id: string | null; retry_version: number | null; retry_ship_from: string | null; shipper_id: string | null; carrier_origin: string | null; retry_unverified: number | null; lookup_attempts: number; next_lookup_at: number | null };

/** Explicit legal state transitions for labels and in-flight Pitney Bowes purchases. */
export const LABEL_STATE_TRANSITIONS: Readonly<Record<Label["status"], readonly Label["status"][]>> = {
  // A cancel Pitney Bowes does not confirm leaves the label `cancel_pending`. Checking it
  // again resolves to `cancelled`, or back to `bought` only when PB shows the label is still live.
  bought: ["cancelled", "cancel_pending"],
  cancel_pending: ["cancelled", "bought"],
  cancelled: [],
};

export const PURCHASE_STATE_TRANSITIONS: Readonly<Record<PurchaseState, readonly PurchaseState[]>> = {
  pending: ["unknown"],
  unknown: [],
};

export function assertLabelStateTransition(from: Label["status"], to: Label["status"]): void {
  if (!LABEL_STATE_TRANSITIONS[from].includes(to)) {
    refuse("INVALID_LABEL_TRANSITION", `Cannot transition label from ${from} to ${to}.`, 409);
  }
}

export function assertPurchaseStateTransition(from: PurchaseState, to: PurchaseState): void {
  if (!PURCHASE_STATE_TRANSITIONS[from].includes(to)) {
    refuse("INVALID_PURCHASE_TRANSITION", `Cannot transition purchase from ${from} to ${to}.`, 409);
  }
}
/** Delivery states that show USPS has the package, so its label can no longer be cancelled. */
const SCANNED_STATES: Readonly<Record<string, string>> = { in_transit: "in transit", out_for_delivery: "out for delivery", delivered: "delivered" };
const NOT_CONNECTED = "Pitney Bowes is not connected to Ship yet, so only TEST orders can get labels: practice labels with no postage.";
/**
 * A cancel was sent to Pitney Bowes and no confirmed answer came back (ship#119): the label
 * may already be voided, so its tracking is held back from Commerce until the merchant
 * checks the cancellation, which asks Pitney Bowes again and resolves it either way.
 */
const CANCEL_UNCERTAIN = "Ship asked Pitney Bowes to cancel this label but did not get a confirmed answer, so Ship does not know yet whether it is cancelled. The tracking number is held back from Commerce until this is resolved. Press Check cancellation to ask Pitney Bowes again.";
/** How long a purchase counts as still in flight before another page may check on it. */
const IN_FLIGHT_MS = 60_000;
/** How long a forwarded "Create shipping label" waits for the store admin's Shipping page to open it. */
const ADMIN_OPEN_MS = 60_000;
/** A Shipping page, or an admin, the plugin has not called from in this long is forgotten: Commerce's button goes back to Ship's own page. */
const ADMIN_PAGE_FRESH_MS = 7 * 86_400_000;
/** Refresh a page's or an admin's last-seen time at most this often, so the plugin's every call does not write. */
const ADMIN_PAGE_TOUCH_MS = 60 * 60_000;
/** The most store admins Ship keeps the last-seen time of; the least recently seen make room. */
const ADMIN_USERS_MAX = 50;
/** Emails compare without case: EmDash's and DinkusKit.com's may spell the same address differently. */
const adminEmail = (email: string) => email.trim().toLowerCase();

/** Orders completed this long before the store first sent Ship anything get no email (clock differences aside). */
const BEFORE_CONNECT_MS = 15 * 60_000;
/** Waits between tries when the email service fails; after the last one the email is given up. */
const EMAIL_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000];
/** A completion older than this is not emailed any more, however it got stuck. */
const EMAIL_MAX_AGE_MS = 3 * 24 * 3_600_000;
const EMAILS_PER_ALARM = 25;
/** Waits between tries when the tracking index cannot be reached; the last one repeats until it can. */
const TRACKING_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 12 * 3_600_000];
const TRACKING_WORK_PER_ALARM = 25;
/** How long Pitney Bowes keeps a bought label's original PDF link (provider-pdf-qualification). */
export const LABEL_PDF_WINDOW_MS = 24 * 3_600_000;
/** Pitney Bowes allows at most three reprint calls per bought shipment (GET /v1/shipments/{shipmentId}). */
export const MAX_PDF_REPRINTS = 3;
/** Waits between background tries at that original link; after the last one Ship gives up, still inside its 24 hours. */
const PDF_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000];
const PDFS_PER_ALARM = 25;
/** Waiting "open this order" handoffs kept per store, one per admin; the oldest make room. */
const ADMIN_OPEN_MAX = 50;
export interface OrderSummary {
  order: ShipOrder;
  labels: Label[];
  address: LabelAddress;
  pendingPackage?: { boxId: string; weightOz: number; service: string };
  /** Earliest proven Commerce observation time (`polled_at` / `acked_at`) per label. */
  labelDeliveredAt?: Record<string, string>;
  /** Earliest time Commerce could have observed each label (including pre-upgrade `label_id IS NULL` rows whose poll predated `polled_at`), used solely as an ambiguity veto. */
  labelPossiblyDeliveredAt?: Record<string, string>;
}

type Fields = Record<string, unknown>;

function refuse(code: string, message: string, status = 400): never {
  throw new ServiceError(status, code, message);
}

function formText(fields: Fields, key: string, label: string, max: number, optional = false): string | undefined {
  const value = typeof fields[key] === "string" ? (fields[key] as string).trim() : "";
  if (!value) return optional ? undefined : refuse("INVALID_INPUT", `${label} is required.`);
  if (value.length > max || NOT_ONE_LINE.test(value)) refuse("INVALID_INPUT", `${label} must be one line of at most ${max} characters.`);
  return value;
}

function formNumber(fields: Fields, key: string, label: string, min: number, max: number): number {
  const raw = typeof fields[key] === "string" ? (fields[key] as string).trim() : fields[key];
  const value = typeof raw === "number" ? raw : raw === "" || raw === undefined ? NaN : Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) refuse("INVALID_INPUT", `${label} must be a number from ${min} to ${max}.`);
  return Math.round(value * 100) / 100;
}

const LABEL_FIELDS = "label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, status, created_by, created_at, cancelled_at, price_cents, refund, shipment_id, delivery_state, delivery_at, delivery_note";

function labelFromRow(row: Record<string, string | number | null>): Label {
  return {
    labelId: row.label_id as string, orderId: row.order_id as string, version: row.version as number, test: row.test === 1,
    service: row.service as ServiceCode, box: JSON.parse(row.box as string) as Box, weightOz: row.weight_oz as number,
    carrier: row.carrier as string, tracking: row.tracking as string, status: row.status as Label["status"],
    createdBy: row.created_by as string, createdAt: row.created_at as string, cancelledAt: row.cancelled_at as string | null,
    practice: row.test === 1 && row.shipment_id === null, priceCents: row.price_cents as number | null, refund: row.refund as string | null,
    delivery: row.delivery_state && row.delivery_at ? { state: row.delivery_state as Delivery["state"], at: row.delivery_at as string, note: row.delivery_note as string | null } : null,
  };
}

/** A label-history page cursor: the last label's created_at and label id, joined by "~". */
function historyCursor(value: string): { createdAt: string; labelId: string } {
  const at = value.indexOf("~");
  const createdAt = value.slice(0, at), labelId = value.slice(at + 1);
  if (at < 1 || value.length > 200 || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(createdAt) || !/^[A-Za-z0-9._:-]{1,120}$/.test(labelId)) {
    refuse("INVALID_INPUT", "before must be the next value of the previous page.");
  }
  return { createdAt, labelId };
}

/** Columns labels gained with Pitney Bowes postage and tracking ownership fencing; a store made before then gets them added once. */
const LABEL_COLUMNS = { price_cents: "INTEGER", shipment_id: "TEXT", pdf_url: "TEXT", pdf_expires_at: "INTEGER", refund: "TEXT", delivery_state: "TEXT", delivery_at: "TEXT", delivery_note: "TEXT", pdf_reprint_attempts: "INTEGER", transaction_id: "TEXT", tracking_rev: "INTEGER NOT NULL DEFAULT 0", purchased_at: "INTEGER" } as const;
const TRACKING_WORK_COLUMNS = { tracking_rev: "INTEGER NOT NULL DEFAULT 0" } as const;

/**
 * When a label's current Pitney Bowes PDF link stops working: the explicit
 * deadline kept for `labels.pdf_url` (purchase request start plus 24 hours, or
 * reprint request start plus 24 hours after a URL reprint), or for a legacy
 * label kept before Ship stored one, its creation time plus 24 hours. No anchor
 * at all means Ship must not guess a fresh deadline.
 */
function pdfExpiryMs(createdAt: string | null, pdfExpiresAt: number | null): number | null {
  if (typeof pdfExpiresAt === "number" && Number.isFinite(pdfExpiresAt)) return pdfExpiresAt;
  const fromCreation = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isFinite(fromCreation) ? fromCreation + LABEL_PDF_WINDOW_MS : null;
}

/**
 * When the alarm looks up a purchase Pitney Bowes never confirmed: once it can no longer be
 * in flight, then after these waits, and a last time shortly before the lookup window closes.
 */
const PURCHASE_RETRY_MS = [5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
const PURCHASE_LAST_LOOKUP_MS = PURCHASE_LOOKUP_WINDOW_MS - 15 * 60_000;
const PURCHASES_PER_ALARM = 25;
/** Unconfirmed purchases created after the bound time that still have a lookup to come, with when it is due. */
const OPEN_LOOKUPS = `SELECT transaction_id, COALESCE(next_lookup_at, created_at + ${IN_FLIGHT_MS}) AS due_at FROM purchases
  WHERE created_at > ? AND COALESCE(next_lookup_at, 0) < created_at + ${PURCHASE_LOOKUP_WINDOW_MS}`;
/** Whether Pitney Bowes can still say if this purchase was bought. */
const lookupOpen = (purchase: Pick<Purchase, "created_at">): boolean => Date.now() - purchase.created_at < PURCHASE_LOOKUP_WINDOW_MS;

/** Older purchases have neither account provenance nor permission to retry on another account. */
const PURCHASE_COLUMNS = { test: "INTEGER NOT NULL DEFAULT 0", retry_id: "TEXT", retry_version: "INTEGER", retry_ship_from: "TEXT", shipper_id: "TEXT", carrier_origin: "TEXT",
  // 1 when the owner's approval was asked for after Pitney Bowes could no longer say whether the label was bought.
  retry_unverified: "INTEGER",
  // The alarm's own lookups; no time yet means the first one is due.
  lookup_attempts: "INTEGER NOT NULL DEFAULT 0", next_lookup_at: "INTEGER" } as const;

/** Columns label_events gained to bind each Commerce event to its exact label row and track Commerce polls/acks vs cancel retirement/hold. */
const LABEL_EVENT_COLUMNS = { label_id: "TEXT", retired: "INTEGER NOT NULL DEFAULT 0", polled_at: "TEXT", held: "INTEGER NOT NULL DEFAULT 0" } as const;

function addColumns(sql: SqlStorage, table: "labels" | "purchases" | "label_events" | "tracking_work", columns: Record<string, string>): Set<string> {
  const present = new Set(sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map(row => row.name));
  const added = new Set<string>();
  for (const [column, type] of Object.entries(columns)) {
    if (!present.has(column)) {
      sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      added.add(column);
    }
  }
  return added;
}

export function addLabelColumns(sql: SqlStorage): void {
  addColumns(sql, "labels", LABEL_COLUMNS);
}

export function addPurchaseColumns(sql: SqlStorage): void {
  addColumns(sql, "purchases", PURCHASE_COLUMNS);
}

/** Complete ECMA-262 WhiteSpace + LineTerminator set so SQLite TRIM matches JS String.prototype.trim(). */
const JS_WHITESPACE = " \t\n\v\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";
const SQL_JS_WS = `'${JS_WHITESPACE}'`;
const MAX_LAZY_RETIRE_PER_POLL = LABELS_PER_LIST;
const BACKFILL_CHUNK_ROWS = 50;
const BACKFILL_ALARM_DELAY_MS = 1_000;
const BACKFILL_VERSION = "8";
const SIDECARS_VERSION = "1";
/** Non-ISO sentinels stored in `label_events.acked_at` so `origin/main`'s `label_events_waiting (acked_at, seq)` index skips held/retired rows with zero new indexes on `label_events`. Real Commerce ACKs are ISO timestamps and overwrite sentinels on late `ackLabel`. */
const ACK_HELD = "held";
const ACK_RETIRED = "retired";
const realAckedAt = (ackedAt: string | null): string | null =>
  ackedAt !== null && ackedAt !== ACK_HELD && ackedAt !== ACK_RETIRED ? ackedAt : null;

const normalizeCarrier = (carrier: string): string => carrier.trim().toUpperCase();

const normalizeTracking = (tracking: string): string => tracking.trim();

const isEarlierTimestamp = (next: string, prev: string): boolean => {
  const nextMs = Date.parse(next), prevMs = Date.parse(prev);
  return Number.isFinite(nextMs) && Number.isFinite(prevMs) ? nextMs < prevMs : next < prev;
};

export function addLabelEventColumns(sql: SqlStorage): void {
  addColumns(sql, "label_events", LABEL_EVENT_COLUMNS);
}

/**
 * The store schema this revision of Ship initializes and upgrades storage to.
 * Every statement is additive and idempotent, so storage created by an earlier
 * revision (v0.3.1) gains the new columns and tables without touching the rows,
 * settings and labels it already holds. The store's constructor runs this once
 * at boot; a test can run it again against older storage to prove the upgrade.
 */
export function initializeStoreSchema(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS orders (
    order_id TEXT PRIMARY KEY, version INTEGER NOT NULL, record TEXT NOT NULL,
    first_received_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS label_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL,
    version INTEGER NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
    created_at TEXT NOT NULL, acked_at TEXT, label_id TEXT, retired INTEGER NOT NULL DEFAULT 0, polled_at TEXT, held INTEGER NOT NULL DEFAULT 0)`);
  addLabelEventColumns(sql);
  // Keep ONLY origin/main's existing index on label_events (zero table scans on upgrade!).
  sql.exec("CREATE INDEX IF NOT EXISTS label_events_waiting ON label_events (acked_at, seq)");
  sql.exec("CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  sql.exec(`CREATE TABLE IF NOT EXISTS boxes (
    box_id TEXT PRIMARY KEY, name TEXT NOT NULL, length_in REAL NOT NULL, width_in REAL NOT NULL,
    height_in REAL NOT NULL, weight_oz REAL NOT NULL, created_at TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS labels (
    label_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, test INTEGER NOT NULL,
    service TEXT NOT NULL, box TEXT NOT NULL, weight_oz REAL NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
    pdf BLOB NOT NULL, status TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT)`);
  addLabelColumns(sql);
  sql.exec(`CREATE TABLE IF NOT EXISTS label_transactions (
    transaction_id TEXT PRIMARY KEY, label_id TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS label_tracking_conflicts (
    label_id TEXT PRIMARY KEY, reason TEXT NOT NULL, recorded_at INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS purchases (
    transaction_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, service TEXT NOT NULL, box TEXT NOT NULL,
    weight_oz REAL NOT NULL, state TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  addPurchaseColumns(sql);
  // Purchases the owner replaced with a new one. Kept beside `purchases`, not in it: every row there blocks a new label.
  sql.exec(`CREATE TABLE IF NOT EXISTS replaced_purchases (
    transaction_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL, test INTEGER NOT NULL, service TEXT NOT NULL,
    box TEXT NOT NULL, weight_oz REAL NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, shipper_id TEXT, carrier_origin TEXT,
    unverified INTEGER NOT NULL, replaced_by TEXT NOT NULL, replaced_by_uid TEXT NOT NULL, replaced_at INTEGER NOT NULL)`);
  // Keep ONLY origin/main's existing index on labels (zero table scans on upgrade!).
  sql.exec("CREATE INDEX IF NOT EXISTS labels_by_order ON labels (order_id, created_at)");
  sql.exec(`CREATE TABLE IF NOT EXISTS shipped_emails (
    order_id TEXT NOT NULL, completed_at TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER, PRIMARY KEY (order_id, completed_at))`);
  sql.exec("CREATE INDEX IF NOT EXISTS shipped_emails_due ON shipped_emails (state, next_at)");
  sql.exec(`CREATE TABLE IF NOT EXISTS tracking_work (
    label_id TEXT PRIMARY KEY, tracking TEXT NOT NULL, action TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, tracking_rev INTEGER NOT NULL DEFAULT 0)`);
  addColumns(sql, "tracking_work", TRACKING_WORK_COLUMNS);
  sql.exec(`CREATE TABLE IF NOT EXISTS label_pdf_work (
    label_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
  sql.exec("CREATE INDEX IF NOT EXISTS label_pdf_work_due ON label_pdf_work (next_at)");
  sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
    session_id TEXT PRIMARY KEY, uid TEXT NOT NULL, email TEXT NOT NULL, refresh_token TEXT NOT NULL,
    checked_at INTEGER NOT NULL, refreshing_until INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);

  // Empty-on-upgrade sidecar tables + triggers (O(1) metadata DDL, zero existing rows scanned on upgrade!).
  // Pre-upgrade rows up to the fixed watermark captured below are populated incrementally in <= 50-write chunks.
  sql.exec(`CREATE TABLE IF NOT EXISTS bound_label_events (
    label_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, seq INTEGER NOT NULL,
    acked INTEGER NOT NULL DEFAULT 0, deliverable INTEGER NOT NULL DEFAULT 0)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS bound_label_events_deliverable
    ON bound_label_events (seq) WHERE deliverable = 1`);
  sql.exec(`CREATE TABLE IF NOT EXISTS unbound_acked_events (
    event_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, version INTEGER NOT NULL,
    carrier TEXT NOT NULL, tracking TEXT NOT NULL, created_at TEXT NOT NULL)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS unbound_acked_events_lookup
    ON unbound_acked_events (order_id, version, carrier, tracking, created_at)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS pending_unbound_events (
    event_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, order_id TEXT NOT NULL, version INTEGER NOT NULL,
    carrier TEXT NOT NULL, tracking TEXT NOT NULL, created_at TEXT NOT NULL, is_null INTEGER NOT NULL)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS pending_unbound_by_track
    ON pending_unbound_events (order_id, carrier, tracking, version, is_null, created_at, seq)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS retired_unbound_events (
    event_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, order_id TEXT NOT NULL, version INTEGER NOT NULL,
    carrier TEXT NOT NULL, tracking TEXT NOT NULL, created_at TEXT NOT NULL)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS retired_unbound_by_track
    ON retired_unbound_events (order_id, version, carrier, tracking, seq)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS track_labels (
    label_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
    status TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL, cancelled_at TEXT)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS track_labels_lookup
    ON track_labels (order_id, carrier, tracking, status, version, created_at)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS track_labels_cancelled_end
    ON track_labels (order_id, carrier, tracking, status, cancelled_at DESC, created_at)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS track_labels_ver_cancelled_end
    ON track_labels (order_id, carrier, tracking, status, version, cancelled_at DESC, created_at)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS track_cancelled_spans (
    order_id TEXT NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL,
    start_at TEXT NOT NULL, end_at TEXT,
    PRIMARY KEY (order_id, carrier, tracking, start_at)) WITHOUT ROWID`);
  sql.exec(`CREATE TABLE IF NOT EXISTS ver_cancelled_spans (
    order_id TEXT NOT NULL, carrier TEXT NOT NULL, tracking TEXT NOT NULL, version INTEGER NOT NULL,
    start_at TEXT NOT NULL, end_at TEXT,
    PRIMARY KEY (order_id, carrier, tracking, version, start_at)) WITHOUT ROWID`);
  sql.exec(`CREATE TABLE IF NOT EXISTS order_event_index (
    order_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (order_id, seq))`);

  const normNewCarrier = `UPPER(TRIM(NEW.carrier, ${SQL_JS_WS}))`;
  const normNewTracking = `TRIM(NEW.tracking, ${SQL_JS_WS})`;
  const normOldCarrier = `UPPER(TRIM(OLD.carrier, ${SQL_JS_WS}))`;
  const normOldTracking = `TRIM(OLD.tracking, ${SQL_JS_WS})`;
  const normColCarrier = `UPPER(TRIM(carrier, ${SQL_JS_WS}))`;
  const normColTracking = `TRIM(tracking, ${SQL_JS_WS})`;
  // The two span tables differ only in the version column, so one template writes the SQL for both.
  const spanTables = [{ table: "track_cancelled_spans", versioned: false }, { table: "ver_cancelled_spans", versioned: true }];
  const mergeNewSpansSql = spanTables.map(({ table, versioned }) => {
    const sameSpan = `order_id = NEW.order_id AND carrier = ${normNewCarrier} AND tracking = ${normNewTracking}${versioned ? " AND version = NEW.version" : ""}`;
    return `
    INSERT OR REPLACE INTO ${table} (order_id, carrier, tracking, ${versioned ? "version, " : ""}start_at, end_at)
    VALUES (
      NEW.order_id, ${normNewCarrier}, ${normNewTracking},${versioned ? " NEW.version," : ""}
      COALESCE(
        (SELECT CASE WHEN end_at IS NULL OR end_at >= NEW.created_at THEN start_at ELSE NEW.created_at END
          FROM ${table}
          WHERE ${sameSpan}
            AND start_at <= NEW.created_at
          ORDER BY start_at DESC LIMIT 1),
        NEW.created_at
      ),
      CASE
        WHEN NEW.cancelled_at IS NULL THEN NULL
        WHEN (SELECT CASE WHEN end_at IS NULL THEN 1 ELSE 0 END FROM ${table}
               WHERE ${sameSpan}
                 AND start_at <= NEW.cancelled_at
               ORDER BY start_at DESC LIMIT 1) = 1 THEN NULL
        ELSE COALESCE(
          (SELECT CASE WHEN end_at > NEW.cancelled_at THEN end_at ELSE NEW.cancelled_at END FROM ${table}
            WHERE ${sameSpan}
              AND start_at <= NEW.cancelled_at
            ORDER BY start_at DESC LIMIT 1),
          NEW.cancelled_at
        )
      END
    );
    DELETE FROM ${table}
    WHERE ${sameSpan}
      AND start_at > (
        SELECT start_at FROM ${table}
          WHERE ${sameSpan}
            AND start_at <= NEW.created_at
          ORDER BY start_at DESC LIMIT 1
      )
      AND (
        (SELECT end_at FROM ${table}
          WHERE ${sameSpan}
            AND start_at <= NEW.created_at
          ORDER BY start_at DESC LIMIT 1) IS NULL
        OR start_at <= (
          SELECT end_at FROM ${table}
            WHERE ${sameSpan}
              AND start_at <= NEW.created_at
            ORDER BY start_at DESC LIMIT 1
        )
      );`;
  }).join("");
  const rebuildSpansForSql = (ref: "OLD" | "NEW") => {
    const cExpr = ref === "OLD" ? normOldCarrier : normNewCarrier;
    const tExpr = ref === "OLD" ? normOldTracking : normNewTracking;
    return spanTables.map(({ table, versioned }) => {
      const sameVersion = versioned ? ` AND version = ${ref}.version` : "";
      return `
      DELETE FROM ${table}
        WHERE order_id = ${ref}.order_id AND carrier = ${cExpr} AND tracking = ${tExpr}${sameVersion};
      INSERT INTO ${table} (order_id, carrier, tracking, ${versioned ? "version, " : ""}start_at, end_at)
      SELECT ${ref}.order_id, ${cExpr}, ${tExpr},${versioned ? ` ${ref}.version,` : ""}
        MIN(s), CASE WHEN MAX(e) = char(1114111) THEN NULL ELSE MAX(e) END
      FROM (
        SELECT s, e,
          SUM(CASE WHEN prev_max_e IS NULL OR s > prev_max_e THEN 1 ELSE 0 END)
            OVER (ORDER BY s ASC, e DESC ROWS UNBOUNDED PRECEDING) AS grp
        FROM (
          SELECT s, e,
            MAX(e) OVER (ORDER BY s ASC, e DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max_e
          FROM (
            SELECT created_at AS s, COALESCE(cancelled_at, char(1114111)) AS e
            FROM labels
            WHERE order_id = ${ref}.order_id AND ${normColCarrier} = ${cExpr} AND ${normColTracking} = ${tExpr}${sameVersion}
              AND status = 'cancelled' AND (cancelled_at IS NULL OR cancelled_at >= created_at)
          )
        )
      )
      GROUP BY grp;`;
    }).join("");
  };

  const trackLabelSql = `    INSERT OR REPLACE INTO track_labels (label_id, order_id, carrier, tracking, status, version, created_at, cancelled_at)
    VALUES (NEW.label_id, NEW.order_id, ${normNewCarrier}, ${normNewTracking}, NEW.status, NEW.version, NEW.created_at, NEW.cancelled_at);
    UPDATE bound_label_events
      SET deliverable = CASE
        WHEN NEW.status = 'bought'
          AND EXISTS (SELECT 1 FROM label_events WHERE event_id = bound_label_events.event_id AND acked_at IS NULL AND retired = 0 AND held = 0)
        THEN 1 ELSE 0 END
      WHERE label_id = NEW.label_id;`;
  sql.exec(`CREATE TRIGGER IF NOT EXISTS labels_ai_track AFTER INSERT ON labels BEGIN
${trackLabelSql}
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS labels_au_track AFTER UPDATE OF status, cancelled_at, carrier, tracking, version, created_at ON labels BEGIN
${trackLabelSql}
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS labels_ad_track AFTER DELETE ON labels BEGIN
    DELETE FROM track_labels WHERE label_id = OLD.label_id;
    UPDATE bound_label_events SET deliverable = 0 WHERE label_id = OLD.label_id;
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS labels_ai_cancel_spans AFTER INSERT ON labels
    WHEN NEW.status = 'cancelled' AND (NEW.cancelled_at IS NULL OR NEW.cancelled_at >= NEW.created_at) BEGIN
    ${mergeNewSpansSql}
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS labels_au_cancel_spans_add AFTER UPDATE OF status, cancelled_at, carrier, tracking, version, created_at ON labels
    WHEN OLD.status != 'cancelled' AND NEW.status = 'cancelled' AND (NEW.cancelled_at IS NULL OR NEW.cancelled_at >= NEW.created_at) BEGIN
    ${mergeNewSpansSql}
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS labels_au_cancel_spans_rebuild AFTER UPDATE OF status, cancelled_at, carrier, tracking, version, created_at ON labels
    WHEN OLD.status = 'cancelled' BEGIN
    ${rebuildSpansForSql("OLD")}
    ${rebuildSpansForSql("NEW")}
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS labels_ad_cancel_spans_rebuild AFTER DELETE ON labels
    WHEN OLD.status = 'cancelled' BEGIN
    ${rebuildSpansForSql("OLD")}
  END`);

  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_ai_order AFTER INSERT ON label_events BEGIN
    INSERT OR IGNORE INTO order_event_index (order_id, seq) VALUES (NEW.order_id, NEW.seq);
  END`);
  const boundEventSql = `    INSERT OR REPLACE INTO bound_label_events (label_id, event_id, seq, acked, deliverable)
    VALUES (
      NEW.label_id, NEW.event_id, NEW.seq,
      CASE WHEN NEW.acked_at IS NOT NULL AND NEW.acked_at NOT IN ('held', 'retired') THEN 1 ELSE 0 END,
      CASE WHEN NEW.acked_at IS NULL AND NEW.retired = 0 AND NEW.held = 0
             AND EXISTS (SELECT 1 FROM labels WHERE label_id = NEW.label_id AND status = 'bought')
           THEN 1 ELSE 0 END
    );`;
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_ai_bound AFTER INSERT ON label_events
    WHEN NEW.label_id IS NOT NULL AND substr(NEW.label_id, 1, 7) != 'record_' BEGIN
${boundEventSql}
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_au_bound AFTER UPDATE OF acked_at, retired, held, label_id ON label_events
    WHEN NEW.label_id IS NOT NULL AND substr(NEW.label_id, 1, 7) != 'record_' BEGIN
${boundEventSql}
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_ai_unbound_acked AFTER INSERT ON label_events
    WHEN (NEW.label_id IS NULL OR substr(NEW.label_id, 1, 7) = 'record_')
      AND NEW.acked_at IS NOT NULL AND NEW.acked_at NOT IN ('held', 'retired') BEGIN
    INSERT OR REPLACE INTO unbound_acked_events (event_id, order_id, version, carrier, tracking, created_at)
    VALUES (NEW.event_id, NEW.order_id, NEW.version, UPPER(TRIM(NEW.carrier, ${SQL_JS_WS})), TRIM(NEW.tracking, ${SQL_JS_WS}), NEW.created_at);
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_au_unbound_acked AFTER UPDATE OF acked_at, retired, label_id ON label_events
    WHEN NEW.label_id IS NULL OR substr(NEW.label_id, 1, 7) = 'record_' BEGIN
    DELETE FROM unbound_acked_events WHERE event_id = NEW.event_id AND (NEW.acked_at IS NULL OR NEW.acked_at IN ('held', 'retired'));
    INSERT OR REPLACE INTO unbound_acked_events (event_id, order_id, version, carrier, tracking, created_at)
    SELECT NEW.event_id, NEW.order_id, NEW.version, UPPER(TRIM(NEW.carrier, ${SQL_JS_WS})), TRIM(NEW.tracking, ${SQL_JS_WS}), NEW.created_at
    WHERE NEW.acked_at IS NOT NULL AND NEW.acked_at NOT IN ('held', 'retired');
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_ai_pending_unbound AFTER INSERT ON label_events
    WHEN (NEW.label_id IS NULL OR substr(NEW.label_id, 1, 7) = 'record_')
      AND NEW.retired = 0 AND (NEW.acked_at IS NULL OR NEW.acked_at = 'held') BEGIN
    INSERT OR REPLACE INTO pending_unbound_events (event_id, seq, order_id, version, carrier, tracking, created_at, is_null)
    VALUES (NEW.event_id, NEW.seq, NEW.order_id, NEW.version, UPPER(TRIM(NEW.carrier, ${SQL_JS_WS})), TRIM(NEW.tracking, ${SQL_JS_WS}), NEW.created_at, CASE WHEN NEW.label_id IS NULL THEN 1 ELSE 0 END);
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_au_pending_unbound AFTER UPDATE OF acked_at, retired, held, label_id ON label_events
    WHEN NEW.label_id IS NULL OR substr(NEW.label_id, 1, 7) = 'record_' BEGIN
    DELETE FROM pending_unbound_events WHERE event_id = NEW.event_id AND (NEW.retired != 0 OR (NEW.acked_at IS NOT NULL AND NEW.acked_at != 'held'));
    INSERT OR REPLACE INTO pending_unbound_events (event_id, seq, order_id, version, carrier, tracking, created_at, is_null)
    SELECT NEW.event_id, NEW.seq, NEW.order_id, NEW.version, UPPER(TRIM(NEW.carrier, ${SQL_JS_WS})), TRIM(NEW.tracking, ${SQL_JS_WS}), NEW.created_at, CASE WHEN NEW.label_id IS NULL THEN 1 ELSE 0 END
    WHERE NEW.retired = 0 AND (NEW.acked_at IS NULL OR NEW.acked_at = 'held');
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_ai_retired_unbound AFTER INSERT ON label_events
    WHEN (NEW.label_id IS NULL OR substr(NEW.label_id, 1, 7) = 'record_')
      AND NEW.retired != 0 AND (NEW.acked_at IS NULL OR NEW.acked_at IN ('held', 'retired')) BEGIN
    INSERT OR REPLACE INTO retired_unbound_events (event_id, seq, order_id, version, carrier, tracking, created_at)
    VALUES (NEW.event_id, NEW.seq, NEW.order_id, NEW.version, UPPER(TRIM(NEW.carrier, ${SQL_JS_WS})), TRIM(NEW.tracking, ${SQL_JS_WS}), NEW.created_at);
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_au_retired_unbound AFTER UPDATE OF acked_at, retired, label_id ON label_events
    WHEN NEW.label_id IS NULL OR substr(NEW.label_id, 1, 7) = 'record_' BEGIN
    DELETE FROM retired_unbound_events WHERE event_id = NEW.event_id AND (NEW.retired = 0 OR (NEW.acked_at IS NOT NULL AND NEW.acked_at NOT IN ('held', 'retired')));
    INSERT OR REPLACE INTO retired_unbound_events (event_id, seq, order_id, version, carrier, tracking, created_at)
    SELECT NEW.event_id, NEW.seq, NEW.order_id, NEW.version, UPPER(TRIM(NEW.carrier, ${SQL_JS_WS})), TRIM(NEW.tracking, ${SQL_JS_WS}), NEW.created_at
    WHERE NEW.retired != 0 AND (NEW.acked_at IS NULL OR NEW.acked_at IN ('held', 'retired'));
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS label_events_ad_cleanup AFTER DELETE ON label_events BEGIN
    DELETE FROM order_event_index WHERE order_id = OLD.order_id AND seq = OLD.seq;
    DELETE FROM bound_label_events WHERE event_id = OLD.event_id;
    DELETE FROM unbound_acked_events WHERE event_id = OLD.event_id;
    DELETE FROM pending_unbound_events WHERE event_id = OLD.event_id;
    DELETE FROM retired_unbound_events WHERE event_id = OLD.event_id;
  END`);
}

/**
 * TEST orders get free Pitney Bowes sandbox labels only while Ship runs on PB's
 * sandbox, checked here by name so a live setup can never buy postage for one.
 */
export function testUsesSandbox(env: Env): boolean {
  return env.PB_ENVIRONMENT === "sandbox" && pitneyConfig(env) !== null;
}

/** Pitney Bowes failures become messages for the owner's page. */
function asServiceError(error: unknown): unknown {
  if (!(error instanceof PitneyError)) return error;
  if (error.kind === "refused") return new ServiceError(422, "PITNEY_BOWES_REFUSED", error.message);
  return new ServiceError(503, "PITNEY_BOWES_UNAVAILABLE", error.message);
}

/** A purchase goes ahead without its alarm; Commerce's next call sets it again. */
function alarmUnavailable(error: unknown): void {
  console.error("ship purchase lookup alarm unavailable", error instanceof Error ? error.message : "unknown");
}

function randomDigits(count: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(count)), byte => String(byte % 10)).join("");
}

/** A label Ship bought, as Commerce picks it up from GET /v1/labels. */
export interface LabelEvent {
  recipient?: "ship-sandbox"; generation?: string; mode?: "test";
  eventId: string;
  orderId: string;
  version: number;
  carrier: string;
  tracking: string;
}

export type LabelPdfResult = ArrayBuffer | Uint8Array | "not_ready" | "expired" | "cancel_pending" | "cancelled" | null;

/**
 * One store's shipping: the latest version of each Commerce order and the
 * labels Commerce has not picked up yet. One Durable Object per store id, so
 * stores never share data.
 */
export class StoreShipping extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  /** Cancels in progress, by label, so a second press waits for the first. */
  private readonly cancels = new Map<string, Promise<Outcome>>();
  /** Reprint fallbacks in progress, by label, so rapid or concurrent prints share one carrier call. */
  private readonly pdfReprints = new Map<string, Promise<LabelPdfResult>>();
  /** Allow only one active carrier lookup per purchase, not one per browser tab. */
  private readonly purchaseLookups = new Set<string>();
  private readonly purchaseWrites = new Set<string>();
  private trackingSyncInFlight: Promise<void> | null = null;
  private trackingSyncDirty = false;
  private sidecarsVerified = false;
  private sidecarsVersionPersisted = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    initializeStoreSchema(this.sql);

    // Capture a fixed O(1) upgrade watermark (PK rightmost-leaf MAX) BEFORE any post-upgrade
    // purchase fires triggers, so post-upgrade writes can neither skip historical rows nor stall
    // backfill indefinitely. Empty stores write nothing to store_meta (preserving isolation startup).
    if (this.isSidecarsDone(this.meta("sidecars_v"))) {
      this.sidecarsVerified = true;
      this.sidecarsVersionPersisted = true;
    } else if (this.meta("sidecar_targets") === null) {
      const maxLabelRowid = this.sql.exec<{ m: number }>("SELECT COALESCE(MAX(rowid), 0) AS m FROM labels").one().m;
      const maxEventSeq = this.sql.exec<{ m: number }>("SELECT COALESCE(MAX(seq), 0) AS m FROM label_events").one().m;
      if (maxLabelRowid === 0 && maxEventSeq === 0) {
        this.sidecarsVerified = true;
      } else {
        const iso = isolation(this.env);
        const isoOk = !iso || this.meta("isolation_tuple") === JSON.stringify({ recipient: iso.recipient, generation: iso.generation, site: iso.site });
        if (isoOk) {
          this.setMeta("sidecar_targets", JSON.stringify({ labelRowid: maxLabelRowid, eventSeq: maxEventSeq }));
        }
      }
    }
  }

  private sidecarsDoneValue(): string {
    const iso = isolation(this.env);
    return iso ? `${SIDECARS_VERSION}:iso:${iso.allowedOrderId}` : SIDECARS_VERSION;
  }

  private backfillDoneValue(): string {
    const iso = isolation(this.env);
    return iso ? `${BACKFILL_VERSION}:iso:${iso.allowedOrderId}` : BACKFILL_VERSION;
  }

  private isSidecarsDone(value: string | null): boolean {
    if (value === SIDECARS_VERSION) return true;
    const iso = isolation(this.env);
    return Boolean(iso && value === `${SIDECARS_VERSION}:iso:${iso.allowedOrderId}`);
  }

  private isBackfillDone(value: string | null): boolean {
    if (value === BACKFILL_VERSION) return true;
    const iso = isolation(this.env);
    return Boolean(iso && value === `${BACKFILL_VERSION}:iso:${iso.allowedOrderId}`);
  }

  /** Records `sidecars_v` once on brand-new stores after their first admitted write. */
  private persistSidecarsReady(): void {
    if (this.sidecarsVersionPersisted || !this.sidecarsVerified) return;
    this.setMeta("sidecars_v", this.sidecarsDoneValue());
    this.sidecarsVersionPersisted = true;
  }

  /**
   * True when the sidecar tables contain every admitted pre-upgrade row up to the fixed upgrade
   * watermark. Always O(1) — never infers completion from non-emptiness.
   */
  private sidecarsReady(): boolean {
    if (this.sidecarsVerified) return true;
    if (this.isSidecarsDone(this.meta("sidecars_v"))) {
      this.sidecarsVerified = true;
      this.sidecarsVersionPersisted = true;
      return true;
    }
    if (this.meta("sidecar_targets") !== null || this.meta("sidecar_backfill_cursor") !== null) {
      return false;
    }
    const maxLabelRowid = this.sql.exec<{ m: number }>("SELECT COALESCE(MAX(rowid), 0) AS m FROM labels").one().m;
    const maxEventSeq = this.sql.exec<{ m: number }>("SELECT COALESCE(MAX(seq), 0) AS m FROM label_events").one().m;
    if (maxLabelRowid === 0 && maxEventSeq === 0) {
      this.sidecarsVerified = true;
      return true;
    }
    return false;
  }

  private sidecarTargets(): { labelRowid: number; eventSeq: number; wroteMeta: boolean } {
    const raw = this.meta("sidecar_targets");
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { labelRowid?: unknown; eventSeq?: unknown };
        if (typeof parsed.labelRowid === "number" && typeof parsed.eventSeq === "number") {
          return { labelRowid: parsed.labelRowid, eventSeq: parsed.eventSeq, wroteMeta: false };
        }
      } catch {
        // Fall through to capture fresh watermark.
      }
    }
    const target = {
      labelRowid: this.sql.exec<{ m: number }>("SELECT COALESCE(MAX(rowid), 0) AS m FROM labels").one().m,
      eventSeq: this.sql.exec<{ m: number }>("SELECT COALESCE(MAX(seq), 0) AS m FROM label_events").one().m,
    };
    this.setMeta("sidecar_targets", JSON.stringify(target));
    return { ...target, wroteMeta: true };
  }

  private pendingTargetEventSeq(): { eventSeq: number; wroteMeta: boolean } {
    const raw = this.meta("sidecar_targets");
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { eventSeq?: unknown };
        if (typeof parsed.eventSeq === "number") {
          return { eventSeq: parsed.eventSeq, wroteMeta: false };
        }
      } catch {
        // Fall through to capture fresh eventSeq watermark.
      }
    }
    const eventSeq = this.sql.exec<{ m: number }>("SELECT COALESCE(MAX(seq), 0) AS m FROM label_events").one().m;
    this.setMeta("sidecar_targets", JSON.stringify({ labelRowid: 0, eventSeq }));
    return { eventSeq, wroteMeta: true };
  }

  /**
   * Merges a single cancelled interval `[createdAt, cancelledAt]` into `track_cancelled_spans`
   * and `ver_cancelled_spans` in O(log N) / O(1) amortized, returning the exact count of SQL
   * write statements executed so Phase L enforces the strict `<= 50` total-writes-per-wake cap.
   */
  private mergeCancelledSpan(
    orderId: string,
    normCarrier: string,
    normTracking: string,
    version: number,
    createdAt: string,
    cancelledAt: string | null,
  ): number {
    if (cancelledAt !== null && cancelledAt < createdAt) return 0;
    let writes = 0;
    const mergeInto = (withVersion: boolean): void => {
      const tbl = withVersion ? "ver_cancelled_spans" : "track_cancelled_spans";
      const keyCols = withVersion ? "order_id = ? AND carrier = ? AND tracking = ? AND version = ?" : "order_id = ? AND carrier = ? AND tracking = ?";
      const keyArgs: (string | number)[] = withVersion ? [orderId, normCarrier, normTracking, version] : [orderId, normCarrier, normTracking];
      const left = this.sql.exec<{ start_at: string; end_at: string | null }>(
        `SELECT start_at, end_at FROM ${tbl} WHERE ${keyCols} AND start_at <= ? ORDER BY start_at DESC LIMIT 1`,
        ...keyArgs, createdAt).toArray()[0];
      const right = cancelledAt === null
        ? undefined
        : this.sql.exec<{ start_at: string; end_at: string | null }>(
          `SELECT start_at, end_at FROM ${tbl} WHERE ${keyCols} AND start_at <= ? ORDER BY start_at DESC LIMIT 1`,
          ...keyArgs, cancelledAt).toArray()[0];
      const ms = left && (left.end_at === null || left.end_at >= createdAt) ? left.start_at : createdAt;
      let me: string | null;
      if (cancelledAt === null) {
        me = null;
      } else if (right && right.end_at === null) {
        me = null;
      } else if (right && right.end_at !== null && right.end_at > cancelledAt) {
        me = right.end_at;
      } else {
        me = cancelledAt;
      }
      if (left && left.start_at === ms && left.end_at === me) return;
      if (withVersion) {
        const r = this.sql.exec(
          "INSERT OR REPLACE INTO ver_cancelled_spans (order_id, carrier, tracking, version, start_at, end_at) VALUES (?, ?, ?, ?, ?, ?)",
          orderId, normCarrier, normTracking, version, ms, me);
        writes += Math.max(1, r.rowsWritten);
      } else {
        const r = this.sql.exec(
          "INSERT OR REPLACE INTO track_cancelled_spans (order_id, carrier, tracking, start_at, end_at) VALUES (?, ?, ?, ?, ?)",
          orderId, normCarrier, normTracking, ms, me);
        writes += Math.max(1, r.rowsWritten);
      }
      if (me === null || (right && right.start_at > ms)) {
        const d = me === null
          ? this.sql.exec(`DELETE FROM ${tbl} WHERE ${keyCols} AND start_at > ?`, ...keyArgs, ms)
          : this.sql.exec(`DELETE FROM ${tbl} WHERE ${keyCols} AND start_at > ? AND start_at <= ?`, ...keyArgs, ms, me);
        writes += Math.max(1, d.rowsWritten);
      }
    };
    mergeInto(false);
    mergeInto(true);
    return writes;
  }

  /**
   * Incrementally populates sidecar tables for admitted pre-upgrade rows strictly up to the fixed
   * upgrade watermark (`rowid <= target.labelRowid`, `seq <= target.eventSeq`) under a strict total
   * trigger-expanded SQL row-write budget (`<= writeBudget`, including cursor/version `store_meta`
   * writes). In an isolated store, unadmitted rows are skipped without copying them into sidecars
   * while advancing the cursor so admitted legacy purchases are never permanently deferred.
   */
  private backfillSidecarsChunk(writeBudget = BACKFILL_CHUNK_ROWS, readBudget = BACKFILL_CHUNK_ROWS): { hasMore: boolean; writes: number; rowsRead: number } {
    if (this.sidecarsReady()) {
      const hadPersisted = this.sidecarsVersionPersisted;
      this.persistSidecarsReady();
      return { hasMore: false, writes: !hadPersisted && this.sidecarsVersionPersisted ? 1 : 0, rowsRead: 0 };
    }
    const iso = isolation(this.env);
    if (iso) {
      const expected = JSON.stringify({ recipient: iso.recipient, generation: iso.generation, site: iso.site });
      if (this.meta("isolation_tuple") !== expected) return { hasMore: false, writes: 0, rowsRead: 0 };
    }
    // Reserve 4 SQLite rowsWritten for cursor/completion store_meta writes (table + PK index).
    const dataBudget = Math.max(1, writeBudget - 4);
    let writes = 0;
    let rowsRead = 0;
    const targets = this.sidecarTargets();
    if (targets.wroteMeta) writes += 2;
    let rawCursor = this.meta("sidecar_backfill_cursor");
    let phase: "L" | "E" = rawCursor?.startsWith("E:") ? "E" : "L";
    let pos = rawCursor ? Number(rawCursor.slice(2)) : 0;
    if (!Number.isInteger(pos) || pos < 0) pos = 0;

    if (phase === "L") {
      if (targets.labelRowid > pos) {
        const fetchLimit = Math.max(1, Math.min(readBudget - rowsRead, dataBudget - writes));
        const rows = this.sql.exec<{
          rowid: number; label_id: string; order_id: string; carrier: string; tracking: string;
          status: Label["status"]; version: number; created_at: string; cancelled_at: string | null;
        }>(
          `SELECT rowid, label_id, order_id, carrier, tracking, status, version, created_at, cancelled_at
            FROM labels WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC LIMIT ?`,
          pos, targets.labelRowid, fetchLimit + 1).toArray();
        const hasMoreLabels = rows.length > fetchLimit;
        const chunk = hasMoreLabels ? rows.slice(0, fetchLimit) : rows;
        let lastRowid = pos;
        let stoppedEarly = false;
        for (const l of chunk) {
          if (iso) {
            let admitted = false;
            try { admitted = this.readOrder(l.order_id) !== null; } catch { admitted = false; }
            if (!admitted) {
              lastRowid = l.rowid;
              rowsRead++;
              continue;
            }
          }
          const isCancelledSpan = l.status === "cancelled" && (l.cancelled_at === null || l.cancelled_at >= l.created_at);
          // track_labels has 3 secondary indexes (4 rowsWritten) + up to 4 rowsWritten for cancelled spans.
          const neededWrites = isCancelledSpan ? 8 : 4;
          if (writes > 0 && writes + neededWrites > dataBudget) {
            stoppedEarly = true;
            break;
          }
          const normCarrier = normalizeCarrier(l.carrier);
          const normTracking = normalizeTracking(l.tracking);
          const ins = this.sql.exec(
            `INSERT OR IGNORE INTO track_labels (label_id, order_id, carrier, tracking, status, version, created_at, cancelled_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            l.label_id, l.order_id, normCarrier, normTracking, l.status, l.version, l.created_at, l.cancelled_at);
          writes += Math.max(1, ins.rowsWritten);
          if (isCancelledSpan) {
            writes += this.mergeCancelledSpan(l.order_id, normCarrier, normTracking, l.version, l.created_at, l.cancelled_at);
          }
          lastRowid = l.rowid;
          rowsRead++;
        }
        if (hasMoreLabels || stoppedEarly) {
          this.setMeta("sidecar_backfill_cursor", `L:${lastRowid}`);
          writes++;
          return { hasMore: true, writes, rowsRead };
        }
      }
      phase = "E";
      pos = 0;
      rawCursor = "E:0";
      if (targets.eventSeq > 0 && (writes >= dataBudget || rowsRead >= readBudget)) {
        this.setMeta("sidecar_backfill_cursor", "E:0");
        writes++;
        return { hasMore: true, writes, rowsRead };
      }
    }

    if (targets.eventSeq > pos) {
      const fetchLimit = Math.max(1, Math.min(readBudget - rowsRead, dataBudget - writes));
      const events = this.sql.exec<{
        seq: number; event_id: string; order_id: string; version: number; carrier: string; tracking: string;
        created_at: string; acked_at: string | null; label_id: string | null; retired: number; held: number;
        bound_status: Label["status"] | null;
      }>(
        `SELECT e.seq, e.event_id, e.order_id, e.version, e.carrier, e.tracking, e.created_at, e.acked_at, e.label_id, e.retired, e.held, l.status AS bound_status
          FROM label_events e
          LEFT JOIN labels l ON l.label_id = e.label_id
          WHERE e.seq > ? AND e.seq <= ? ORDER BY e.seq ASC LIMIT ?`,
        pos, targets.eventSeq, fetchLimit + 1).toArray();
      const hasMoreEvents = events.length > fetchLimit;
      const chunk = hasMoreEvents ? events.slice(0, fetchLimit) : events;
      let lastSeq = pos;
      let stoppedEarly = false;
      for (const ev of chunk) {
        if (iso) {
          let admitted = false;
          try { admitted = this.readOrder(ev.order_id) !== null; } catch { admitted = false; }
          if (!admitted) {
            lastSeq = ev.seq;
            rowsRead++;
            continue;
          }
        }
        const isBound = ev.label_id !== null && !ev.label_id.startsWith("record_");
        const acked = realAckedAt(ev.acked_at);
        const normCarrier = isBound ? "" : normalizeCarrier(ev.carrier);
        const normTracking = isBound ? "" : normalizeTracking(ev.tracking);
        const staleHeldBound = isBound && ev.acked_at === ACK_HELD && ev.retired === 0
          && (ev.bound_status === "bought" || ev.bound_status === "cancelled");
        const staleHeldUnbound = !isBound && ev.acked_at === ACK_HELD && ev.retired === 0
          && !this.hasTrackLabelWithStatus(ev.order_id, normCarrier, normTracking, "cancel_pending");
        const secondaryPending = !isBound && acked === null && ev.retired === 0 && (ev.acked_at === null || ev.acked_at === ACK_HELD);
        const secondaryRetired = !isBound && acked === null && ev.retired !== 0 && (ev.acked_at === null || ev.acked_at === ACK_HELD || ev.acked_at === ACK_RETIRED);
        const hasSecondary = isBound || acked !== null || secondaryPending || secondaryRetired;
        // Reserve full trigger- and index-expanded rowsWritten (1 order_event_index + 2 secondary sidecar + up to 8 for stale-held UPDATE).
        const neededWrites = 1 + (hasSecondary ? 2 : 0) + (staleHeldBound || staleHeldUnbound ? 8 : 0);
        if (writes > 0 && writes + neededWrites > dataBudget) {
          stoppedEarly = true;
          break;
        }
        const rIdx = this.sql.exec("INSERT OR IGNORE INTO order_event_index (order_id, seq) VALUES (?, ?)", ev.order_id, ev.seq);
        writes += Math.max(1, rIdx.rowsWritten);
        if (isBound) {
          const deliverable = ev.acked_at === null && ev.retired === 0 && ev.held === 0 && ev.bound_status === "bought" ? 1 : 0;
          const rBound = this.sql.exec("INSERT OR IGNORE INTO bound_label_events (label_id, event_id, seq, acked, deliverable) VALUES (?, ?, ?, ?, ?)",
            ev.label_id, ev.event_id, ev.seq, acked !== null ? 1 : 0, deliverable);
          writes += Math.max(1, rBound.rowsWritten);
          if (staleHeldBound) {
            const rUpd = ev.bound_status === "bought"
              ? this.sql.exec("UPDATE label_events SET held = 0, acked_at = NULL WHERE event_id = ? AND acked_at = ? AND retired = 0", ev.event_id, ACK_HELD)
              : this.sql.exec("UPDATE label_events SET retired = 1, held = 0, acked_at = ? WHERE event_id = ? AND acked_at = ? AND retired = 0", ACK_RETIRED, ev.event_id, ACK_HELD);
            writes += Math.max(1, rUpd.rowsWritten);
          }
        } else if (acked !== null) {
          const rAck = this.sql.exec(
            `INSERT OR IGNORE INTO unbound_acked_events (event_id, order_id, version, carrier, tracking, created_at)
              VALUES (?, ?, ?, ?, ?, ?)`,
            ev.event_id, ev.order_id, ev.version, normCarrier, normTracking, ev.created_at);
          writes += Math.max(1, rAck.rowsWritten);
        } else if (secondaryPending) {
          const rPend = this.sql.exec(
            `INSERT OR IGNORE INTO pending_unbound_events (event_id, seq, order_id, version, carrier, tracking, created_at, is_null)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            ev.event_id, ev.seq, ev.order_id, ev.version, normCarrier, normTracking, ev.created_at, ev.label_id === null ? 1 : 0);
          writes += Math.max(1, rPend.rowsWritten);
          if (staleHeldUnbound) {
            // Phase L already populated track_labels; releasing a stale mid-backfill hold returns
            // the row to acked_at IS NULL so Phase 3 classifies (delivers or retires) it cleanly.
            const rUpd = this.sql.exec("UPDATE label_events SET held = 0, acked_at = NULL WHERE event_id = ? AND acked_at = ? AND retired = 0", ev.event_id, ACK_HELD);
            writes += Math.max(1, rUpd.rowsWritten);
          }
        } else if (secondaryRetired) {
          const rRet = this.sql.exec(
            `INSERT OR IGNORE INTO retired_unbound_events (event_id, seq, order_id, version, carrier, tracking, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ev.event_id, ev.seq, ev.order_id, ev.version, normCarrier, normTracking, ev.created_at);
          writes += Math.max(1, rRet.rowsWritten);
        }
        lastSeq = ev.seq;
        rowsRead++;
      }
      if (hasMoreEvents || stoppedEarly) {
        this.setMeta("sidecar_backfill_cursor", `E:${lastSeq}`);
        writes++;
        return { hasMore: true, writes, rowsRead };
      }
    }

    // Keep sidecar_targets until Phase 3 pending classification completes so Phase 3 stays
    // strictly bounded by the fixed upgrade watermark (never chasing post-upgrade purchases).
    const rSidecarsV = this.sql.exec("INSERT INTO store_meta (key, value) VALUES ('sidecars_v', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", this.sidecarsDoneValue());
    const rDelCur = this.sql.exec("DELETE FROM store_meta WHERE key = 'sidecar_backfill_cursor'");
    writes += Math.max(1, rSidecarsV.rowsWritten) + rDelCur.rowsWritten;
    this.sidecarsVerified = true;
    this.sidecarsVersionPersisted = true;
    return { hasMore: false, writes, rowsRead };
  }

  /**
   * Processes at most `limit` total trigger-expanded SQL row writes (and at most `limit` rows
   * scanned) per wake across sidecar backfill and pending-row classification strictly within
   * `(cursor, target.eventSeq]` using `origin/main`'s existing `label_events_waiting (acked_at, seq)`
   * index and O(1) sidecar probes.
   */
  private backfillLegacyChunk(limit = BACKFILL_CHUNK_ROWS): boolean {
    if (this.isBackfillDone(this.meta("legacy_events_backfill_v"))) return false;
    if (this.sql.exec<{ n: number }>("SELECT 1 AS n FROM label_events LIMIT 1").toArray().length === 0) return false;
    const iso = isolation(this.env);
    if (iso) {
      const expected = JSON.stringify({ recipient: iso.recipient, generation: iso.generation, site: iso.site });
      if (this.meta("isolation_tuple") !== expected) return false;
    }
    const sidecar = this.backfillSidecarsChunk(limit, limit);
    if (sidecar.hasMore) return true;
    if (!this.sidecarsReady()) return false;
    let writes = sidecar.writes;
    let rowsRead = sidecar.rowsRead;
    // Reserve 6 SQLite rowsWritten for Phase 3's cursor/completion store_meta updates (table + PK index
    // for setMeta + up to 2 deleted keys) and up to 8 trigger/index-expanded rowsWritten per UPDATE label_events.
    const dataWriteLimit = Math.max(1, limit - 6);
    const UPDATE_EVENT_MAX_ROW_WRITES = 8;
    if (writes + UPDATE_EVENT_MAX_ROW_WRITES > dataWriteLimit || rowsRead >= limit) return true;
    const targets = this.pendingTargetEventSeq();
    if (targets.wroteMeta) writes += 2;
    if (writes + UPDATE_EVENT_MAX_ROW_WRITES > dataWriteLimit) return true;
    const remainingReads = limit - rowsRead;
    const rawCursor = this.meta("legacy_events_backfill_cursor");
    const parsedCursor = rawCursor !== null ? Number(rawCursor) : 0;
    const cursorSeq = Number.isInteger(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0;
    const candidates = this.sql.exec<{
      seq: number; event_id: string; order_id: string; version: number; carrier: string; tracking: string;
      created_at: string; label_id: string | null; retired: number; polled_at: string | null; held: number; bound_status: Label["status"] | null;
    }>(
      `SELECT e.seq, e.event_id, e.order_id, e.version, e.carrier, e.tracking, e.created_at, e.label_id, e.retired, e.polled_at, e.held, l.status AS bound_status
        FROM label_events e INDEXED BY label_events_waiting
        LEFT JOIN labels l ON l.label_id = e.label_id
        WHERE e.acked_at IS NULL AND e.seq > ? AND e.seq <= ?
        ORDER BY e.seq ASC LIMIT ?`, cursorSeq, targets.eventSeq, remainingReads + 1).toArray();
    const hasMore = candidates.length > remainingReads;
    const chunk = hasMore ? candidates.slice(0, remainingReads) : candidates;
    const deliveredNullVerKeys = new Set<string>();
    let stoppedEarly = false;
    let lastSeq: number | null = null;
    for (const ev of chunk) {
      if (iso) {
        let admitted = false;
        try { admitted = this.readOrder(ev.order_id) !== null; } catch { admitted = false; }
        if (!admitted) {
          lastSeq = ev.seq;
          rowsRead++;
          continue;
        }
      }
      if (ev.retired !== 0) {
        if (writes + UPDATE_EVENT_MAX_ROW_WRITES > dataWriteLimit) { stoppedEarly = true; break; }
        let res: { rowsWritten: number };
        if (ev.polled_at === null) {
          res = this.sql.exec("UPDATE label_events SET acked_at = ?, held = 0 WHERE event_id = ? AND acked_at IS NULL AND retired = 1", ACK_RETIRED, ev.event_id);
        } else if (ev.bound_status === "bought") {
          res = this.sql.exec("UPDATE label_events SET retired = 0, held = 0, acked_at = NULL WHERE event_id = ? AND retired = 1 AND acked_at IS NULL", ev.event_id);
        } else if (ev.bound_status === null) {
          const normCarrier = normalizeCarrier(ev.carrier);
          const normTracking = normalizeTracking(ev.tracking);
          const recovered = this.canRecoverUnboundRetired(ev.order_id, ev.version, normCarrier, normTracking, ev.created_at);
          if (recovered.recover) {
            res = this.sql.exec("UPDATE label_events SET retired = 0, held = ?, acked_at = ? WHERE event_id = ? AND retired = 1 AND acked_at IS NULL",
              recovered.hold ? 1 : 0, recovered.hold ? ACK_HELD : null, ev.event_id);
          } else {
            res = this.sql.exec("UPDATE label_events SET acked_at = ?, held = 0 WHERE event_id = ? AND acked_at IS NULL AND retired = 1", ACK_RETIRED, ev.event_id);
          }
        } else {
          res = this.sql.exec("UPDATE label_events SET acked_at = ?, held = 0 WHERE event_id = ? AND acked_at IS NULL AND retired = 1", ACK_RETIRED, ev.event_id);
        }
        writes += Math.max(1, res.rowsWritten);
      } else {
        const verdict = this.classifyPendingEvent(ev, deliveredNullVerKeys, true);
        if (verdict === "retire") {
          if (writes + UPDATE_EVENT_MAX_ROW_WRITES > dataWriteLimit) { stoppedEarly = true; break; }
          const res = this.sql.exec("UPDATE label_events SET retired = 1, held = 0, acked_at = ? WHERE event_id = ? AND acked_at IS NULL AND retired = 0", ACK_RETIRED, ev.event_id);
          writes += Math.max(1, res.rowsWritten);
        } else if (verdict === "hold") {
          if (writes + UPDATE_EVENT_MAX_ROW_WRITES > dataWriteLimit) { stoppedEarly = true; break; }
          const res = this.sql.exec("UPDATE label_events SET held = 1, acked_at = ? WHERE event_id = ? AND acked_at IS NULL AND retired = 0", ACK_HELD, ev.event_id);
          writes += Math.max(1, res.rowsWritten);
        } else if (ev.held !== 0) {
          if (writes + UPDATE_EVENT_MAX_ROW_WRITES > dataWriteLimit) { stoppedEarly = true; break; }
          const res = this.sql.exec("UPDATE label_events SET held = 0 WHERE event_id = ? AND acked_at IS NULL AND retired = 0 AND held = 1", ev.event_id);
          writes += Math.max(1, res.rowsWritten);
        }
      }
      lastSeq = ev.seq;
      rowsRead++;
    }
    if (hasMore || stoppedEarly) {
      if (lastSeq !== null) this.setMeta("legacy_events_backfill_cursor", String(lastSeq));
      return true;
    }
    if (this.sidecarsReady()) {
      this.setMeta("legacy_events_backfill_v", this.backfillDoneValue());
      this.sql.exec("DELETE FROM store_meta WHERE key IN ('legacy_events_backfill_cursor', 'sidecar_targets')");
    }
    return false;
  }

  /** Processes at most one bounded backfill chunk and schedules a follow-up alarm when more remain. */
  private async advanceBackfill(): Promise<void> {
    if (this.isBackfillDone(this.meta("legacy_events_backfill_v"))) return;
    if (this.backfillLegacyChunk(BACKFILL_CHUNK_ROWS)) {
      await this.wakeAt(Date.now() + BACKFILL_ALARM_DELAY_MS);
    }
  }

  private storeSiteId(): string | null {
    if (this.ctx.id.name) return this.ctx.id.name;
    const saved = this.meta("site_id");
    if (saved) return saved;
    const kept = this.meta("isolation_tuple");
    if (!kept) return null;
    try {
      const parsed = JSON.parse(kept) as { site?: unknown };
      return typeof parsed.site === "string" && parsed.site ? parsed.site : null;
    } catch {
      return null;
    }
  }

  private rememberStoreSiteId(): void {
    if (!isolation(this.env) && this.ctx.id.name && this.meta("site_id") !== this.ctx.id.name) {
      this.setMeta("site_id", this.ctx.id.name);
    }
  }

  private isStoreAdmitted(): boolean {
    const config = isolation(this.env);
    const site = this.storeSiteId() ?? "";
    if (config) {
      return config.site === site && (this.env.SHIP_STORE_IDS === undefined || servesStore(this.env, site));
    }
    return isMultiTenant(this.env) || servesStore(this.env, site);
  }

  private checkIsolation(): void {
    const config = isolation(this.env), kept = this.meta("isolation_tuple");
    if (!config) {
      if (kept) throw new ServiceError(403, "FORBIDDEN", "isolated storage cannot serve legacy requests");
      if (!isMultiTenant(this.env)) {
        assertSite(this.env, this.storeSiteId() ?? "");
      }
      this.rememberStoreSiteId();
      return;
    }
    const expected = JSON.stringify({ recipient: config.recipient, generation: config.generation, site: config.site });
    if (kept && kept !== expected) throw new ServiceError(403, "FORBIDDEN", "storage generation does not match");
    assertSite(this.env, config.site);
    if (!kept) {
      if (this.sql.exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM orders) + (SELECT COUNT(*) FROM sessions) + (SELECT COUNT(*) FROM labels) + (SELECT COUNT(*) FROM label_events) + (SELECT COUNT(*) FROM purchases) + (SELECT COUNT(*) FROM boxes) + (SELECT COUNT(*) FROM store_meta) + (SELECT COUNT(*) FROM shipped_emails) + (SELECT COUNT(*) FROM tracking_work) + (SELECT COUNT(*) FROM label_pdf_work) AS n").one().n) throw new ServiceError(403, "FORBIDDEN", "isolated storage must start empty");
      this.setMeta("isolation_tuple", expected);
    }
  }
  private admitStoredOrder(order: ShipOrder): void {
    this.checkIsolation();
    assertTuple(this.env, order as unknown as Record<string, unknown>);
    assertOrder(this.env, order.orderId, order.test);
  }
  private async admitLabel(labelId: string): Promise<void> {
    this.checkIsolation();
    if (!isolation(this.env)) return;
    const id = await this.labelOrder(labelId), order = id ? await this.getOrder(id) : null;
    if (!order) throw new ServiceError(404, "NOT_FOUND", "label not found");
    this.admitStoredOrder(order);
  }
  private meta(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM store_meta WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO store_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  /**
   * A person signed in through DinkusKit.com. The refresh token stays here, never in
   * the browser. The first sign-in fills the reply-to address with their email.
   */
  async startSession(uid: string, email: string, refreshToken: string): Promise<string> {
    this.checkIsolation();
    const sessionId = crypto.randomUUID();
    this.sql.exec(`INSERT INTO sessions (session_id, uid, email, refresh_token, checked_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      sessionId, uid, email, refreshToken, Math.floor(Date.now() / 1000), new Date().toISOString());
    this.sql.exec("INSERT OR IGNORE INTO store_meta (key, value) VALUES ('reply_to', ?)", email);
    return sessionId;
  }

  /**
   * The session, and the refresh token when it is due for a check with DinkusKit.com.
   * Only one request at a time gets the token: a refresh token works once, and a
   * second use would end the person's sign-in. The others carry on in the grace window.
   */
  async readSession(sessionId: string): Promise<{ uid: string; email: string; refreshToken?: string; refreshLock?: number; withinGrace: boolean } | null> {
    this.checkIsolation();
    const row = this.sql.exec<{ uid: string; email: string; refresh_token: string; checked_at: number; refreshing_until: number }>(
      "SELECT uid, email, refresh_token, checked_at, refreshing_until FROM sessions WHERE session_id = ?", sessionId).toArray()[0];
    if (!row) return null;
    const now = Math.floor(Date.now() / 1000);
    const withinGrace = now - row.checked_at < GRACE_SECONDS;
    if (now - row.checked_at < REFRESH_SECONDS) return { uid: row.uid, email: row.email, withinGrace };
    if (row.refreshing_until > now) return withinGrace ? { uid: row.uid, email: row.email, withinGrace } : null;
    const refreshLock = now + 30;
    this.sql.exec("UPDATE sessions SET refreshing_until = ? WHERE session_id = ?", refreshLock, sessionId);
    return { uid: row.uid, email: row.email, refreshToken: row.refresh_token, refreshLock, withinGrace };
  }

  async refreshedSession(sessionId: string, refreshToken: string, email: string, expectedRefreshToken?: string, expectedRefreshLock?: number): Promise<boolean> {
    this.checkIsolation();
    const now = Math.floor(Date.now() / 1000);
    if (expectedRefreshToken !== undefined && expectedRefreshLock !== undefined) {
      this.sql.exec("UPDATE sessions SET refresh_token = ?, email = ?, checked_at = ?, refreshing_until = 0 WHERE session_id = ? AND refresh_token = ? AND refreshing_until = ?",
        refreshToken, email, now, sessionId, expectedRefreshToken, expectedRefreshLock);
    } else if (expectedRefreshToken !== undefined) {
      this.sql.exec("UPDATE sessions SET refresh_token = ?, email = ?, checked_at = ?, refreshing_until = 0 WHERE session_id = ? AND refresh_token = ?",
        refreshToken, email, now, sessionId, expectedRefreshToken);
    } else {
      this.sql.exec("UPDATE sessions SET refresh_token = ?, email = ?, checked_at = ?, refreshing_until = 0 WHERE session_id = ?",
        refreshToken, email, now, sessionId);
    }
    return this.sql.exec("SELECT 1 FROM sessions WHERE session_id = ?", sessionId).toArray().length > 0;
  }

  /** DinkusKit.com was busy or down: try again on a later page. */
  async refreshFailed(sessionId: string, expectedRefreshLock?: number): Promise<boolean> {
    this.checkIsolation();
    if (expectedRefreshLock === undefined) {
      this.sql.exec("UPDATE sessions SET refreshing_until = 0 WHERE session_id = ?", sessionId);
    } else {
      this.sql.exec("UPDATE sessions SET refreshing_until = 0 WHERE session_id = ? AND refreshing_until = ?", sessionId, expectedRefreshLock);
    }
    return this.sql.exec("SELECT 1 FROM sessions WHERE session_id = ?", sessionId).toArray().length > 0;
  }

  /**
   * The token route issued a replacement refresh token but its pass could not be verified: keep the
   * new token so the next check can use it. `checked_at` is untouched — only a successful check
   * extends the grace window, so an unverified answer never keeps a session alive longer.
   * Guarded on the expected previous token (and lock when supplied) so a late refresher never
   * overwrites a newer token or clears a successor's refresh lock.
   */
  async preserveRefreshToken(sessionId: string, refreshToken: string, expectedRefreshToken: string, expectedRefreshLock?: number): Promise<boolean> {
    this.checkIsolation();
    if (expectedRefreshLock === undefined) {
      this.sql.exec("UPDATE sessions SET refresh_token = ?, refreshing_until = 0 WHERE session_id = ? AND refresh_token = ?",
        refreshToken, sessionId, expectedRefreshToken);
    } else {
      this.sql.exec("UPDATE sessions SET refresh_token = ?, refreshing_until = 0 WHERE session_id = ? AND refresh_token = ? AND refreshing_until = ?",
        refreshToken, sessionId, expectedRefreshToken, expectedRefreshLock);
    }
    return this.sql.exec("SELECT 1 FROM sessions WHERE session_id = ?", sessionId).toArray().length > 0;
  }

  async endSession(sessionId: string): Promise<void> {
    this.checkIsolation();
    this.sql.exec("DELETE FROM sessions WHERE session_id = ?", sessionId);
  }

  /** Where shoppers' replies to the shipped email go. */
  async saveReplyTo(fields: Fields): Promise<Outcome> {
    try {
      this.checkIsolation();
      const replyTo = formText(fields, "replyTo", "Reply-to email", 254)!;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo)) refuse("INVALID_INPUT", "Reply-to email must be an email address.");
      this.setMeta("reply_to", replyTo);
      return ok(await this.getSettings());
    } catch (error) {
      return toOutcome(error);
    }
  }

  async getSettings(): Promise<Settings> {
    return this.readSettings();
  }

  private readSettings(): Settings {
    this.checkIsolation();
    const shipFrom = this.meta("ship_from");
    const boxes = this.sql.exec<{ box_id: string; name: string; length_in: number; width_in: number; height_in: number; weight_oz: number }>(
      "SELECT * FROM boxes ORDER BY created_at, box_id").toArray()
      .map(row => ({ boxId: row.box_id, name: row.name, lengthIn: row.length_in, widthIn: row.width_in, heightIn: row.height_in, weightOz: row.weight_oz }));
    return {
      shipFrom: shipFrom ? JSON.parse(shipFrom) as ShipFrom : null, boxes, storeName: this.meta("store_name"), replyTo: this.meta("reply_to"),
      postageConnected: pitneyConfig(this.env) !== null, testSandbox: testUsesSandbox(this.env),
      postageAccount: this.postageAccount(),
      signupDeveloperId: !isolation(this.env) && pitneyConfig(this.env) && this.env.PB_DEVELOPER_ID ? this.env.PB_DEVELOPER_ID : null,
    };
  }

  /** The one US address this store ships from, printed as the label's return address. */
  async saveShipFrom(fields: Fields): Promise<Outcome> {
    try {
      this.checkIsolation();
      const company = formText(fields, "company", "Company", 200, true);
      const line2 = formText(fields, "line2", "Address line 2", 200, true);
      const shipFrom: ShipFrom = {
        name: formText(fields, "name", "Name", 200)!, ...(company ? { company } : {}),
        line1: formText(fields, "line1", "Address", 200)!, ...(line2 ? { line2 } : {}),
        city: formText(fields, "city", "City", 200)!, region: formText(fields, "region", "State", 200)!,
        postalCode: formText(fields, "postalCode", "ZIP code", 20)!,
      };
      const checked = labelAddress(shipFrom);
      if (!checked.ok) refuse("INVALID_INPUT", checked.problem.replace(/ (Add|Fix) .*$/, ""));
      this.setMeta("ship_from", JSON.stringify({ ...shipFrom, region: checked.state, postalCode: checked.zip }));
      return ok(await this.getSettings());
    } catch (error) {
      return toOutcome(error);
    }
  }

  /** Box sizes are the owner's own; none are built in (order-and-shipping-decisions answer 11). */
  async addBox(fields: Fields): Promise<Outcome> {
    try {
      this.checkIsolation();
      const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM boxes").one().n;
      if (count >= MAX_BOXES) refuse("INVALID_INPUT", `A store can keep at most ${MAX_BOXES} box sizes.`);
      const box: Box = {
        boxId: `box_${crypto.randomUUID()}`, name: formText(fields, "name", "Box name", 60)!,
        lengthIn: formNumber(fields, "lengthIn", "Length (in)", 0.1, 108), widthIn: formNumber(fields, "widthIn", "Width (in)", 0.1, 108),
        heightIn: formNumber(fields, "heightIn", "Height (in)", 0.1, 108), weightOz: formNumber(fields, "weightOz", "Empty box weight (oz)", 0, MAX_WEIGHT_OZ),
      };
      this.sql.exec("INSERT INTO boxes (box_id, name, length_in, width_in, height_in, weight_oz, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        box.boxId, box.name, box.lengthIn, box.widthIn, box.heightIn, box.weightOz, new Date().toISOString());
      return ok(box, 201);
    } catch (error) {
      return toOutcome(error);
    }
  }

  private postageAccount(): PostageAccount | null {
    const kept = this.meta("pb_account");
    return kept ? JSON.parse(kept) as PostageAccount : null;
  }

  private writePostageAccount(account: PostageAccount | null): void {
    this.ctx.storage.transactionSync(() => {
      if (account) this.setMeta("pb_account", JSON.stringify(account));
      else this.sql.exec("DELETE FROM store_meta WHERE key = 'pb_account'");
      // A Disconnect also supersedes pending checks when no account was saved.
      this.setMeta("pb_account_revision", crypto.randomUUID());
    });
  }

  /**
   * Connects the owner's own PB postage account (decision 2a). The username and password
   * go to PB once to find the account's Shipper ID; Ship keeps only what PostageAccount holds.
   */
  async connectPostage(fields: Fields, uid: string): Promise<Outcome> {
    try {
      this.checkIsolation();
      const config = pitneyConfig(this.env);
      const developerId = this.env.PB_DEVELOPER_ID;
      if (isolation(this.env)) refuse("FORBIDDEN", "owner postage connections are unavailable in the isolated test service", 403);
      if (!config || !developerId) refuse("POSTAGE_NOT_CONNECTED", "Ship cannot connect Pitney Bowes accounts yet.", 409);
      const username = formText(fields, "username", "Pitney Bowes username", 254)!;
      const password = typeof fields.password === "string" ? fields.password : "";
      if (!password || password.length > 200) refuse("INVALID_INPUT", "Enter your Pitney Bowes password.");
      const revision = this.meta("pb_account_revision");
      let merchant: Awaited<ReturnType<typeof authorizeMerchant>>;
      try {
        merchant = await authorizeMerchant(config, developerId, username, password);
      } finally {
        // Once the settings change, neither a successful nor a failed check describes the current form.
        if (this.meta("pb_account_revision") !== revision) {
          refuse("POSTAGE_SETTINGS_CHANGED", "Postage settings changed while Ship checked the account. Review the current settings before connecting again.", 409);
        }
      }
      const account: PostageAccount = {
        shipperId: merchant.shipperId, company: merchant.company, email: merchant.email,
        accountEnding: merchant.accountNumber ? merchant.accountNumber.slice(-4) : null,
        connectedBy: uid, connectedAt: new Date().toISOString(),
      };
      this.writePostageAccount(account);
      return ok(account);
    } catch (error) {
      return toOutcome(asServiceError(error));
    }
  }

  /** Real orders cannot get labels again until an account is connected. Labels already bought stay, and can still be cancelled. */
  async disconnectPostage(): Promise<Outcome> {
    try {
      this.checkIsolation();
      if (isolation(this.env)) refuse("FORBIDDEN", "owner postage connections are unavailable in the isolated test service", 403);
      this.writePostageAccount(null);
      return ok({ disconnected: true });
    } catch (error) {
      return toOutcome(error);
    }
  }

  /**
   * Who pays for a label: a TEST order's sandbox label is paid by PB's sandbox test
   * merchant; a real order's by the store's own connected postage account, never DinkusKit's.
   */
  private postageConfig(test: boolean): PbConfig {
    const config = pitneyConfig(this.env);
    if (!config) refuse("POSTAGE_NOT_CONNECTED", NOT_CONNECTED, 409);
    if (test) return config;
    const account = this.postageAccount();
    if (!account) refuse("NO_POSTAGE_ACCOUNT", "Connect your Pitney Bowes postage account in Settings before buying labels for real orders.", 409);
    return { ...config, shipperId: account.shipperId };
  }

  async removeBox(boxId: string): Promise<Outcome> {
    try {
      this.checkIsolation();
      this.sql.exec("DELETE FROM boxes WHERE box_id = ?", boxId);
      return ok({ boxId });
    } catch (error) {
      return toOutcome(error);
    }
  }

  private labelsFor(orderId: string): Label[] {
    return this.sql.exec<Record<string, string | number | null>>(
      `SELECT ${LABEL_FIELDS} FROM labels WHERE order_id = ? ORDER BY created_at`, orderId).toArray().map(labelFromRow);
  }

  /** `labelsFor` many orders in one query, through the same labels_by_order index and in the same order. */
  private labelsByOrder(orderIds: string[]): Map<string, Label[]> {
    const byOrder = new Map<string, Label[]>(orderIds.map(orderId => [orderId, []]));
    const rows = this.sql.exec<Record<string, string | number | null>>(
      `SELECT ${LABEL_FIELDS} FROM labels WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY order_id, created_at, rowid`, JSON.stringify(orderIds));
    for (const row of rows) byOrder.get(row.order_id as string)!.push(labelFromRow(row));
    return byOrder;
  }

  /**
   * Computes two observation maps per label for completed-order attribution in O(E log L + L):
   * - `deliveredAt`: earliest *proven* Commerce observation (`polled_at` / `acked_at`, never backdated
   *   to `created_at`), used as the sole source of promotion eligibility.
   * - `possiblyDeliveredAt`: earliest time Commerce *could* have observed the label, including
   *   pre-upgrade `label_id IS NULL` rows whose `origin/main` poll was never recorded in `polled_at`
   *   (even if re-polled later or retired with a lost ACK), used solely as an ambiguity veto.
   */
  private deliveredLabelsFor(orderId: string, labels: Label[]): { deliveredAt: Record<string, string>; possiblyDeliveredAt: Record<string, string> } {
    // Before sidecar backfill finishes, fail closed with empty delivery maps instead of scanning
    // label_events unindexed per completed order (unambiguous single-label completed orders skip
    // deliveredLabelsFor altogether via needsDeliveryAttribution).
    if (!this.sidecarsReady()) return { deliveredAt: {}, possiblyDeliveredAt: {} };
    const rows = this.sql.exec<{ label_id: string | null; version: number; carrier: string; tracking: string; created_at: string; polled_at: string | null; acked_at: string | null; retired: number }>(
      `SELECT e.label_id, e.version, e.carrier, e.tracking, e.created_at, e.polled_at, e.acked_at, e.retired
        FROM order_event_index idx
        JOIN label_events e ON e.seq = idx.seq
        WHERE idx.order_id = ?
        ORDER BY idx.seq ASC`, orderId).toArray();
    const byId = new Map<string, Label>();
    for (const label of labels) byId.set(label.labelId, label);
    const boundIds = new Set<string>();
    for (const row of rows) if (row.label_id !== null && byId.has(row.label_id)) boundIds.add(row.label_id);
    interface GroupEntry { label: Label; endAt: string | null; endMs: number }
    interface TimestampGroup { createdAt: string; createdMs: number; entries: GroupEntry[]; provenSuffixMin: (string | null)[]; possibleSuffixMin: (string | null)[] }
    interface GroupIndex { groups: TimestampGroup[]; size: number; maxEnd: number[] }
    const groupsByKey = new Map<string, TimestampGroup[]>();
    const allGroupsByTrack = new Map<string, TimestampGroup[]>();
    const cancelledByTrackAt = new Map<string, Map<string, Label[]>>();
    const endOf = (label: Label): { endAt: string | null; endMs: number } => {
      if (label.status === "cancelled" && label.cancelledAt !== null) {
        const ms = Date.parse(label.cancelledAt);
        return { endAt: label.cancelledAt, endMs: Number.isFinite(ms) ? ms : Infinity };
      }
      return { endAt: null, endMs: Infinity };
    };
    const appendGroup = (map: Map<string, TimestampGroup[]>, mapKey: string, label: Label) => {
      let groups = map.get(mapKey);
      if (!groups) { groups = []; map.set(mapKey, groups); }
      const createdMs = Date.parse(label.createdAt);
      const last = groups[groups.length - 1];
      const entry: GroupEntry = { label, ...endOf(label) };
      if (last && (Number.isFinite(createdMs) && Number.isFinite(last.createdMs) ? last.createdMs === createdMs : last.createdAt === label.createdAt)) {
        last.entries.push(entry);
      } else {
        groups.push({ createdAt: label.createdAt, createdMs, entries: [entry], provenSuffixMin: [], possibleSuffixMin: [] });
      }
    };
    for (const label of labels) {
      const trackKey = `${normalizeCarrier(label.carrier)}\0${normalizeTracking(label.tracking)}`;
      const key = `${label.version}\0${trackKey}`;
      if (label.status === "cancelled" && label.cancelledAt !== null) {
        let trackByTime = cancelledByTrackAt.get(trackKey);
        if (!trackByTime) { trackByTime = new Map(); cancelledByTrackAt.set(trackKey, trackByTime); }
        let trackAtTime = trackByTime.get(label.cancelledAt);
        if (!trackAtTime) { trackAtTime = []; trackByTime.set(label.cancelledAt, trackAtTime); }
        trackAtTime.push(label);
      }
      if (!boundIds.has(label.labelId)) {
        appendGroup(groupsByKey, key, label);
      }
      appendGroup(allGroupsByTrack, trackKey, label);
    }
    const buildGroupIndexMap = (source: Map<string, TimestampGroup[]>): Map<string, GroupIndex> => {
      const indexed = new Map<string, GroupIndex>();
      for (const [mapKey, groups] of source.entries()) {
        for (const group of groups) {
          if (group.entries.length > 1) {
            group.entries.sort((a, b) => a.endMs !== b.endMs ? a.endMs - b.endMs : (a.endAt ?? "\uffff").localeCompare(b.endAt ?? "\uffff"));
          }
          group.provenSuffixMin = new Array<string | null>(group.entries.length).fill(null);
          group.possibleSuffixMin = new Array<string | null>(group.entries.length).fill(null);
        }
        let size = 1;
        while (size < groups.length) size <<= 1;
        const maxEnd = new Array<number>(size * 2).fill(-Infinity);
        for (let i = 0; i < groups.length; i++) {
          maxEnd[size + i] = groups[i]!.entries[groups[i]!.entries.length - 1]!.endMs;
        }
        for (let i = size - 1; i >= 1; i--) {
          maxEnd[i] = Math.max(maxEnd[i << 1]!, maxEnd[(i << 1) | 1]!);
        }
        indexed.set(mapKey, { groups, size, maxEnd });
      }
      return indexed;
    };
    const indexByKey = buildGroupIndexMap(groupsByKey);
    const allIndexByTrack = buildGroupIndexMap(allGroupsByTrack);
    const deliveredAt: Record<string, string> = {};
    const possiblyDeliveredAt: Record<string, string> = {};
    const recordEarliest = (target: Record<string, string>, labelId: string, at: string) => {
      const prev = target[labelId];
      if (!prev || isEarlierTimestamp(at, prev)) target[labelId] = at;
    };
    const findGroupIdx = (groups: TimestampGroup[], eventCreatedAt: string): number => {
      const eventMs = Date.parse(eventCreatedAt);
      let lo = 0, hi = groups.length - 1, match = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const g = groups[mid]!;
        const le = Number.isFinite(eventMs) && Number.isFinite(g.createdMs) ? g.createdMs <= eventMs : g.createdAt <= eventCreatedAt;
        if (le) { match = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      return match;
    };
    const findRightmostActiveGroup = (gi: GroupIndex, hiIdx: number, eventCreatedAt: string): TimestampGroup | null => {
      const eventMs = Date.parse(eventCreatedAt);
      if (!Number.isFinite(eventMs)) {
        for (let i = hiIdx; i >= 0; i--) {
          const last = gi.groups[i]!.entries[gi.groups[i]!.entries.length - 1]!;
          if (last.endAt === null || last.endAt >= eventCreatedAt) return gi.groups[i]!;
        }
        return null;
      }
      const search = (node: number, left: number, right: number): number => {
        if (left > hiIdx || gi.maxEnd[node]! < eventMs) return -1;
        if (left === right) return left;
        const mid = (left + right) >> 1;
        const fromRight = search((node << 1) | 1, mid + 1, right);
        return fromRight !== -1 ? fromRight : search(node << 1, left, mid);
      };
      const idx = search(1, 0, gi.size - 1);
      return idx >= 0 ? gi.groups[idx]! : null;
    };
    const firstActiveIndex = (entries: GroupEntry[], eventCreatedAt: string): number => {
      const eventMs = Date.parse(eventCreatedAt);
      let lo = 0, hi = entries.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const e = entries[mid]!;
        const ge = e.endAt === null
          ? true
          : (Number.isFinite(eventMs) && Number.isFinite(e.endMs) ? e.endMs >= eventMs : e.endAt >= eventCreatedAt);
        if (ge) hi = mid; else lo = mid + 1;
      }
      return lo;
    };
    for (const row of rows) {
      // Promotion eligibility requires a proven Commerce observation (`polled_at` or `acked_at`, never
      // backdated to `created_at`). Ambiguity veto (`possiblyDeliveredAt`) also includes every pre-upgrade
      // `label_id IS NULL` row at `created_at` because `origin/main` did not record `polled_at` — so a
      // pre-upgrade poll followed by a post-completion re-poll, a late ACK, or a lost-ACK retirement can
      // never be masked to falsely expose another label.
      const ackedAt = realAckedAt(row.acked_at);
      const provenAt = row.polled_at !== null
        ? (ackedAt !== null && isEarlierTimestamp(ackedAt, row.polled_at) ? ackedAt : row.polled_at)
        : ackedAt;
      const possibleAt = row.label_id === null
        ? row.created_at
        : (row.polled_at !== null ? provenAt : (ackedAt !== null ? row.created_at : null));
      if (provenAt === null && possibleAt === null) continue;
      if (row.label_id !== null && byId.has(row.label_id)) {
        if (provenAt !== null) recordEarliest(deliveredAt, row.label_id, provenAt);
        if (possibleAt !== null) recordEarliest(possiblyDeliveredAt, row.label_id, possibleAt);
      } else {
        // Both legacy NULL-id rows and synthetic record_* rows (whose label_id names no label row)
        // attribute to unbound labels on matching (version, normalizedCarrier, normalizedTracking),
        // with cross-version cancelled boundary lookups and cross-version fallback for synthetic record_*.
        const trackKey = `${normalizeCarrier(row.carrier)}\0${normalizeTracking(row.tracking)}`;
        const key = `${row.version}\0${trackKey}`;
        if (row.label_id === null && row.polled_at === null && ackedAt !== null) {
          const cancelledAtMatch = cancelledByTrackAt.get(trackKey)?.get(ackedAt);
          if (cancelledAtMatch) {
            let matchedAny = false;
            for (const label of cancelledAtMatch) {
              if (!isEarlierTimestamp(row.created_at, label.createdAt)) {
                matchedAny = true;
                // Record regardless of boundIds so an unpolled bound event on cancelled A never hides
                // A's legacy boundary-time ACK evidence and falsely exposes B as the sole observed label.
                if (provenAt !== null) recordEarliest(deliveredAt, label.labelId, provenAt);
                if (possibleAt !== null) recordEarliest(possiblyDeliveredAt, label.labelId, possibleAt);
              }
            }
            if (matchedAny) continue;
          }
        }
        for (const ts of [row.created_at, provenAt, possibleAt]) {
          if (ts === null) continue;
          const boundaryCancelled = cancelledByTrackAt.get(trackKey)?.get(ts);
          if (!boundaryCancelled) continue;
          for (const label of boundaryCancelled) {
            if (!isEarlierTimestamp(row.created_at, label.createdAt)) {
              if (provenAt !== null) recordEarliest(deliveredAt, label.labelId, provenAt);
              if (possibleAt !== null) recordEarliest(possiblyDeliveredAt, label.labelId, possibleAt);
            }
          }
        }
        const creditGroups = (gi: GroupIndex | undefined): boolean => {
          if (!gi || gi.groups.length === 0) return false;
          // Never credit an event created strictly before the earliest matching label existed.
          const hiIdx = findGroupIdx(gi.groups, row.created_at);
          if (hiIdx < 0) return false;
          // Find the latest group at or before row.created_at that still has an active label at
          // row.created_at (O(log L) via maxEnd segment tree), so an expired later group never hides
          // an earlier still-live label (e.g. B bought 22:00, A bought 22:00:01 & cancelled 22:01).
          const target = findRightmostActiveGroup(gi, hiIdx, row.created_at);
          if (!target) return false;
          const start = firstActiveIndex(target.entries, row.created_at);
          if (start >= target.entries.length) return false;
          if (provenAt !== null && !isEarlierTimestamp(provenAt, target.createdAt)) {
            const prevProven = target.provenSuffixMin[start];
            if (!prevProven || isEarlierTimestamp(provenAt, prevProven)) target.provenSuffixMin[start] = provenAt;
          }
          if (possibleAt !== null && !isEarlierTimestamp(possibleAt, target.createdAt)) {
            const prevPossible = target.possibleSuffixMin[start];
            if (!prevPossible || isEarlierTimestamp(possibleAt, prevPossible)) target.possibleSuffixMin[start] = possibleAt;
          }
          return true;
        };
        if (!creditGroups(indexByKey.get(key)) && row.label_id !== null) {
          creditGroups(allIndexByTrack.get(trackKey));
        }
      }
    }
    for (const map of [groupsByKey, allGroupsByTrack]) {
      for (const groups of map.values()) {
        for (const group of groups) {
          let runningProven: string | null = null;
          let runningPossible: string | null = null;
          for (let i = 0; i < group.entries.length; i++) {
            const candProven = group.provenSuffixMin[i];
            if (candProven && (!runningProven || isEarlierTimestamp(candProven, runningProven))) runningProven = candProven;
            const candPossible = group.possibleSuffixMin[i];
            if (candPossible && (!runningPossible || isEarlierTimestamp(candPossible, runningPossible))) runningPossible = candPossible;
            const labelId = group.entries[i]!.label.labelId;
            if (runningProven) recordEarliest(deliveredAt, labelId, runningProven);
            if (runningPossible) recordEarliest(possiblyDeliveredAt, labelId, runningPossible);
          }
        }
      }
    }
    return { deliveredAt, possiblyDeliveredAt };
  }

  /**
   * Every label the store has, newest first, a page at a time, with the order number
   * each was bought for. `before` is the previous page's `next`. In the isolated test
   * service only the one allowed order's labels are listed.
   */
  async labelHistory(before: string | null, limit: number): Promise<Outcome> {
    try {
      return ok(this.labelPage(before === null ? null : historyCursor(before), limit));
    } catch (error) {
      return toOutcome(error);
    }
  }

  private labelPage(cursor: { createdAt: string; labelId: string } | null, limit: number): { labels: (Label & { number: number | null })[]; next: string | null } {
    this.checkIsolation();
    const rows = this.sql.exec<Record<string, string | number | null>>(
      `SELECT ${LABEL_FIELDS.split(", ").map(name => `l.${name}`).join(", ")}, o.record AS order_record FROM labels l LEFT JOIN orders o ON o.order_id = l.order_id
        WHERE ? IS NULL OR l.created_at < ? OR (l.created_at = ? AND l.label_id < ?)
        ORDER BY l.created_at DESC, l.label_id DESC LIMIT ?`,
      cursor?.createdAt ?? null, cursor?.createdAt ?? null, cursor?.createdAt ?? null, cursor?.labelId ?? null, limit + 1).toArray();
    const labels: (Label & { number: number | null })[] = [];
    for (const row of rows.slice(0, limit)) {
      const order = typeof row.order_record === "string" ? JSON.parse(row.order_record) as ShipOrder : null;
      if (isolation(this.env)) {
        if (!order) continue;
        try { this.admitStoredOrder(order); } catch { continue; }
      }
      labels.push({ ...labelFromRow(row), number: order?.number ?? null });
    }
    const last = rows.length > limit ? rows[limit - 1]! : null;
    return { labels, next: last ? `${last.created_at as string}~${last.label_id as string}` : null };
  }

  /**
   * The carrier's latest word on a live label, from Pitney Bowes's update or the
   * daily check. Applies idempotently only when the label exists, is uncancelled,
   * matches `expectedTracking` (when provided), and never regresses terminal
   * state. Replaying an already-committed matching delivery returns `"delivered"`
   * so lost RPC responses cannot block `markDoneOwned`.
   */
  async recordDelivery(labelId: string, delivery: Delivery, expectedTracking?: string): Promise<Delivery["state"] | null> {
    this.checkIsolation();
    const row = this.sql.exec<{
      status: Label["status"];
      tracking: string;
      delivery_state: Delivery["state"] | null;
      delivery_at: string | null;
    }>(
      "SELECT status, tracking, delivery_state, delivery_at FROM labels WHERE label_id = ? AND test = 0",
      labelId,
    ).toArray()[0];
    if (!row || row.status === "cancelled") return null;
    if (expectedTracking !== undefined && normalizeTracking(row.tracking) !== normalizeTracking(expectedTracking)) return null;
    if (row.delivery_state === "delivered") return "delivered";
    if (row.delivery_state && row.delivery_at && row.delivery_at > delivery.at) return row.delivery_state;
    this.sql.exec(
      "UPDATE labels SET delivery_state = ?, delivery_at = ?, delivery_note = ? WHERE label_id = ? AND test = 0 AND status != 'cancelled'",
      delivery.state, delivery.at, delivery.note, labelId,
    );
    return delivery.state;
  }

  /** Authoritative label claims for TrackingIndex reconciliation. */
  async trackingReconciliationClaims(): Promise<Array<{
    tracking: string;
    labelId: string;
    status: Label["status"];
    deliveryState: Delivery["state"] | null;
    createdAt: number;
  }>> {
    this.checkIsolation();
    const rows = this.sql.exec<{
      tracking: string;
      label_id: string;
      status: Label["status"];
      delivery_state: Delivery["state"] | null;
      created_at: string;
      purchased_at: number | null;
    }>(
      "SELECT tracking, label_id, status, delivery_state, created_at, purchased_at FROM labels WHERE test = 0 ORDER BY created_at ASC, label_id ASC",
    ).toArray();
    return rows.map(row => {
      const parsedCreated = Date.parse(row.created_at);
      const candidates = [row.purchased_at, parsedCreated].filter(
        (t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0,
      );
      return {
        tracking: normalizeTracking(row.tracking),
        labelId: row.label_id,
        status: row.status,
        deliveryState: row.delivery_state,
        createdAt: candidates.length > 0 ? Math.min(...candidates) : 0,
      };
    });
  }

  /** True only when completed-order attribution actually needs delivery history (tracking-less or >1 candidate matching tracking <= completed.at). */
  private needsDeliveryAttribution(order: ShipOrder, labels: Label[]): boolean {
    if (order.status !== "completed" || labels.length === 0) return false;
    const completedTracking = order.completed?.tracking?.trim();
    if (!completedTracking) return true;
    const completedCarrier = order.completed?.carrier?.trim().toUpperCase();
    const completedMs = order.completed?.at ? Date.parse(order.completed.at) : NaN;
    let matches = 0;
    for (const l of labels) {
      if (l.tracking.trim() !== completedTracking) continue;
      if (completedCarrier && l.carrier.trim().toUpperCase() !== completedCarrier) continue;
      if (Number.isFinite(completedMs)) {
        const createdMs = Date.parse(l.createdAt);
        if (Number.isFinite(createdMs) && createdMs > completedMs) continue;
      }
      if (++matches > 1) return true;
    }
    return false;
  }

  /** Orders waiting to ship first, then the most recently changed; at most 200. */
  async listOrders(): Promise<OrderSummary[]> {
    this.checkIsolation();
    const rows = this.sql.exec<{ order_id: string; record: string }>(
      `SELECT order_id, record FROM orders ORDER BY CASE WHEN json_extract(record, '$.status') = 'processing' THEN 0 ELSE 1 END, updated_at DESC LIMIT 200`).toArray();
    const labelsByOrder = this.labelsByOrder(rows.map(row => row.order_id));
    return rows.map(row => {
      const order = JSON.parse(row.record) as ShipOrder;
      this.admitStoredOrder(order);
      const labels = labelsByOrder.get(row.order_id)!;
      const delivery = this.needsDeliveryAttribution(order, labels) ? this.deliveredLabelsFor(order.orderId, labels) : null;
      return {
        order,
        labels,
        address: labelAddress(order.shipTo),
        ...(delivery ? { labelDeliveredAt: delivery.deliveredAt, labelPossiblyDeliveredAt: delivery.possiblyDeliveredAt } : {}),
      };
    });
  }

  async orderSummary(orderId: string): Promise<OrderSummary | null> {
    const order = await this.getOrder(orderId);
    if (!order) return null;
    this.admitStoredOrder(order);
    const pending = this.openPurchase(orderId);
    const labels = this.labelsFor(orderId);
    const delivery = this.needsDeliveryAttribution(order, labels) ? this.deliveredLabelsFor(orderId, labels) : null;
    return {
      order,
      labels,
      address: labelAddress(order.shipTo),
      ...(pending ? { pendingPackage: { boxId: (JSON.parse(pending.box) as Box).boxId, weightOz: pending.weight_oz, service: pending.service } } : {}),
      ...(delivery ? { labelDeliveredAt: delivery.deliveredAt, labelPossiblyDeliveredAt: delivery.possiblyDeliveredAt } : {}),
    };
  }

  /** Checks a label form against the order's latest version and the store's settings. */
  private async labelRequest(orderId: string, fields: Fields, needService: boolean) {
    const summary = await this.orderSummary(orderId);
    if (!summary) refuse("NOT_FOUND", "Ship has not received this order.", 404);
    const { order } = summary;
    this.admitStoredOrder(order);
    this.requireLabelVersion(order, formNumber(fields, "version", "Order version", 1, Number.MAX_SAFE_INTEGER));
    this.refuseIfLabeled(order.orderId);
    if (!summary.address.ok) refuse("ADDRESS_PROBLEM", summary.address.problem, 409);
    const settings = await this.getSettings();
    if (!settings.shipFrom) refuse("NO_SHIP_FROM", "Add your ship-from address in Settings first.", 409);
    const service = fields.service;
    if (needService && (typeof service !== "string" || !(service in SERVICES))) refuse("INVALID_INPUT", "Pick a USPS service.");
    const box = settings.boxes.find(candidate => candidate.boxId === fields.boxId);
    if (!box) refuse("INVALID_INPUT", "Pick one of your box sizes. Add box sizes in Settings.");
    const weightOz = formNumber(fields, "weightOz", "Package weight (oz)", 0.1, MAX_WEIGHT_OZ);
    const to = summary.address as Extract<LabelAddress, { ok: true }>;
    const from = settings.shipFrom;
    const shipment = (code: ServiceCode): PbShipment => ({
      from: { name: from.name, ...(from.company ? { company: from.company } : {}), lines: [from.line1, from.line2].filter((line): line is string => Boolean(line)), city: from.city, state: from.region, zip: from.postalCode },
      to: { name: to.name, lines: to.lines, city: to.city, state: to.state, zip: to.zip },
      service: code, weightOz, lengthIn: box.lengthIn, widthIn: box.widthIn, heightIn: box.heightIn,
    });
    return { order, settings, from, to, box, weightOz, service: service as ServiceCode, shipment };
  }

  private requireOrderVersion(order: ShipOrder, version: number): void {
    if (order.version !== version) {
      refuse("ORDER_CHANGED", "The order changed in Commerce since this page opened. Reload to see the latest.", 409);
    }
  }

  private requireLabelVersion(order: ShipOrder, version: number): void {
    this.requireOrderVersion(order, version);
    if (order.status !== "processing") refuse("ALREADY_COMPLETED", "This order is already Completed in Commerce.", 409);
  }

  /** One live label per order across all order versions; an unconfirmed cancel or in-flight purchase counts too. */
  private refuseIfLabeled(orderId: string): void {
    // An unconfirmed cancellation is resolved before anything else: a replacement bought
    // now could leave two labels, or mail with one Pitney Bowes already voided.
    const pending = this.sql.exec("SELECT 1 FROM labels WHERE order_id = ? AND status = 'cancel_pending'", orderId).toArray().length;
    if (pending) refuse("CANCEL_UNCERTAIN", "This order has a label whose cancellation Ship could not confirm. Press Check cancellation on that label to resolve it before buying another.", 409);
    const live = this.sql.exec("SELECT 1 FROM labels WHERE order_id = ? AND status = 'bought'", orderId).toArray().length;
    if (live) refuse("ALREADY_LABELED", "This order already has a label. Cancel it first to buy another.", 409);
  }

  private openPurchase(orderId: string): Purchase | undefined {
    return this.sql.exec<Purchase>("SELECT * FROM purchases WHERE order_id = ? ORDER BY created_at LIMIT 1", orderId).toArray()[0];
  }

  /** What each USPS service costs for this package, from the store's PB postage account (or PB's sandbox for a TEST order). */
  async quoteLabel(input: { orderId: string; fields: Fields }): Promise<Outcome> {
    try {
      const request = await this.labelRequest(input.orderId, input.fields, false);
      if (request.order.test && !testUsesSandbox(this.env)) refuse("TEST_ORDER", "Practice labels for TEST orders are free.", 409);
      const config = this.postageConfig(request.order.test);
      const codes = Object.keys(SERVICES) as ServiceCode[];
      const prices = await Promise.allSettled(codes.map(code => quote(config, request.shipment(code))));
      const unreachable = prices.find(result => result.status === "rejected" && !(result.reason instanceof PitneyError && result.reason.kind === "refused"));
      if (unreachable) throw unreachable.status === "rejected" && unreachable.reason instanceof PitneyError ? unreachable.reason : new Error("quote failed");
      const quotes: Quotes = {};
      codes.forEach((code, index) => {
        const result = prices[index]!;
        quotes[code] = result.status === "fulfilled" ? result.value : null;
      });
      return ok(quotes);
    } catch (error) {
      return toOutcome(asServiceError(error));
    }
  }

  /**
   * Buys one label for the order's latest version. A TEST order gets a free label
   * from Pitney Bowes's sandbox while Ship runs on it, and stays TEST; otherwise,
   * or when the owner asks for one, it gets a practice label: a PDF marked
   * "TEST - NOT POSTAGE" and a TEST tracking number, with no call to Pitney Bowes.
   * A real order's label is bought from Pitney Bowes and charged to the store's
   * own PB postage account. Either way the label is queued for Commerce, which
   * then marks the order Completed.
   */
  async buyLabel(input: { orderId: string; fields: Fields; uid: string }): Promise<Outcome> {
    try {
      const retry = input.fields.retryTransactionId;
      if (retry !== undefined && (typeof retry !== "string" || !/^shp[a-z0-9]{22}$/.test(retry))) {
        refuse("INVALID_INPUT", "retryTransactionId must name the purchase Ship checked.");
      }
      const checking = input.fields.intent === "lookup" || (retry !== undefined && input.fields.buyAgain === undefined);
      // A lookup uses the saved transaction, even if the order completed or the package was removed.
      const request = checking ? undefined : await this.labelRequest(input.orderId, input.fields, true);
      const order = request?.order ?? this.readOrder(input.orderId);
      if (!order) refuse("NOT_FOUND", "Ship has not received this order.", 404);
      if (checking) this.requireOrderVersion(order, formNumber(input.fields, "version", "Order version", 1, Number.MAX_SAFE_INTEGER));
      const practiceRequested = input.fields.kind === "practice";
      const sandboxRequested = input.fields.kind === "sandbox";
      if (practiceRequested && !order.test) refuse("TEST_ORDER", "Practice labels are only for TEST orders.", 409);
      if (sandboxRequested && !order.test) refuse("TEST_ORDER", "Sandbox labels are only for TEST orders.", 409);
      if (order.test && !practiceRequested && !testUsesSandbox(this.env)) {
        refuse("SANDBOX_UNAVAILABLE", this.openPurchase(order.orderId)
          ? "Sandbox postage is no longer available and the last purchase is unresolved."
          : "Sandbox postage is no longer available. Reopen the order to see the available label options.", 409);
      }
      if (practiceRequested) {
        if (!request || retry !== undefined || input.fields.buyAgain !== undefined) {
          refuse("LABEL_ATTEMPT_CHANGED", "This confirmation does not apply to a practice label. Open the order and check the label options again.", 409);
        }
        return this.practiceLabel(request, input.uid);
      }
      return await this.postageLabel(order, input, request);
    } catch (error) {
      return toOutcome(asServiceError(error));
    }
  }

  private practiceLabel(request: Awaited<ReturnType<StoreShipping["labelRequest"]>>, uid: string): Outcome {
    const { order, from, to, box, weightOz, service } = request;
    if (this.openPurchase(order.orderId)) refuse("LABEL_IN_PROGRESS", "Ship is buying a sandbox label for this order. Reload the page in a moment.", 409);
    const now = new Date().toISOString();
    const label: Label = {
      labelId: `label_${crypto.randomUUID()}`, orderId: order.orderId, version: order.version, test: true,
      service, box, weightOz, carrier: "USPS", tracking: `TEST${randomDigits(18)}`,
      status: "bought", createdBy: uid, createdAt: now, cancelledAt: null, practice: true, priceCents: null, refund: null, delivery: null,
    };
    const pdf = practiceLabelPdf([
      `ORDER: ${order.number === null ? order.orderId : `#${order.number}`}   SERVICE: ${SERVICES[label.service]}`,
      `TRACKING: ${label.tracking}`,
      `FROM: ${from.name}, ${from.city} ${from.region} ${from.postalCode}`,
      `TO: ${to.name}`, ...to.lines.map(line => `    ${line}`), `    ${to.city} ${to.state} ${to.zip}`,
      `BOX: ${box.name} (${box.lengthIn} x ${box.widthIn} x ${box.heightIn} in)   WEIGHT: ${weightOz} oz`,
    ]);
    this.sql.exec(`INSERT INTO labels (label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status, created_by, created_at)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'bought', ?, ?)`,
      label.labelId, label.orderId, label.version, label.service, JSON.stringify(box), weightOz, label.carrier, label.tracking, pdf, label.createdBy, now);
    this.queueLabel({ orderId: order.orderId, version: order.version, carrier: label.carrier, tracking: label.tracking }, label.labelId);
    return ok(label, 201);
  }

  /**
   * Pitney Bowes keeps a purchase's transaction id, so when its answer is lost
   * Ship looks the label up before buying again, and never buys a second label
   * for that order without the owner saying so.
   */
  private async postageLabel(order: ShipOrder, input: { fields: Fields; uid: string }, request?: Awaited<ReturnType<StoreShipping["labelRequest"]>>): Promise<Outcome> {
    // Never buys postage for a TEST order outside Pitney Bowes's sandbox.
    if (order.test && !testUsesSandbox(this.env)) refuse("TEST_ORDER", "TEST orders get practice labels while Ship is not on the Pitney Bowes sandbox.", 409);
    const earlier = this.openPurchase(order.orderId);
    const confirmation = input.fields.buyAgain;
    const retry = input.fields.retryTransactionId;
    const changed = () => refuse("LABEL_ATTEMPT_CHANGED", confirmation === "legacy"
      ? "This confirmation uses an older form. Open Ship to check the label and confirm a replacement there."
      : "This confirmation no longer applies. Check the label again before confirming a replacement.", 409);
    if (input.fields.intent === "lookup" && (!earlier || confirmation !== undefined || retry !== undefined)) changed();
    if (confirmation !== undefined || retry !== undefined) {
      if (earlier?.retry_version !== order.version ||
          confirmation !== undefined && confirmation !== earlier.retry_id ||
          retry !== undefined && retry !== earlier.retry_id) changed();
    } else if (!earlier && input.fields.intent !== "buy") {
      // An unchecked pre-upgrade retry and an old first-buy form look alike.
      // Neither is authority for a new carrier POST. A lookup is still safe.
      refuse("LABEL_FORM_EXPIRED", "This label form is out of date. Reopen the order in Ship to buy a label.", 409);
    }
    const config = this.postageConfig(order.test);
    const transactionId = newTransactionId();
    if (earlier) {
      const id = earlier.transaction_id;
      // A miss on a different account (or carrier environment) says nothing about the original shipment.
      if (earlier.test !== Number(order.test) ||
          (earlier.shipper_id !== null && earlier.shipper_id !== config.shipperId) ||
          (earlier.carrier_origin !== null && earlier.carrier_origin !== config.origin)) {
        refuse("POSTAGE_ACCOUNT_CHANGED", "The last label used a different postage account. Reconnect that account to check the label in Ship.", 409);
      }
      // Age only recovers a pending row left behind by a stopped handler.
      if (this.purchaseWrites.has(id) || (earlier.state === "pending" && Date.now() - earlier.created_at < IN_FLIGHT_MS)) {
        refuse("LABEL_IN_PROGRESS", "Ship is buying a label for this order right now. Reload the page in a moment.", 409);
      }
      if (this.purchaseLookups.has(id)) {
        refuse("LABEL_IN_PROGRESS", "Ship is already checking the last label. Open the order again in a moment.", 409);
      }
      this.purchaseLookups.add(id);
      try {
        const found = await findPurchase(config, id).catch(error => {
          if (!(error instanceof PitneyError)) throw error;
          // Once the window has closed, a declined lookup says as little as a miss, and trying again will not change it.
          if (error.kind === "refused" && !lookupOpen(earlier)) return null;
          throw new ServiceError(503, "PITNEY_BOWES_UNAVAILABLE", error.message);
        });
        if (found) return ok(await this.finishPurchase(earlier, found), 201);
        // Read after the answer came back, so one that straddles the deadline counts as too late.
        const unverified = !lookupOpen(earlier);
        const missed = unverified
          ? `Ship cannot tell whether the last label was bought: Pitney Bowes only answers that for 24 hours, and Ship asked for the label on ${new Date(earlier.created_at).toISOString().slice(0, 10)}. Look for it in your Pitney Bowes transactions.`
          : "Pitney Bowes did not find the last label.";
        const missedCode = unverified ? "LAST_LABEL_UNVERIFIED" : "CHECK_PITNEY_BOWES";
        // An order update can land during the lookup. Keep the earlier attempt
        // and require confirmation on the current order before buying anything new.
        const current = this.readOrder(order.orderId);
        if (!current) refuse("NOT_FOUND", "Ship has not received this order.", 404);
        this.requireOrderVersion(current, order.version);
        if (current.status !== "processing") {
          refuse("ALREADY_COMPLETED", `${missed} Ship cannot buy a replacement for a completed order.`, 409);
        }
        this.refuseIfLabeled(order.orderId);
        if (this.openPurchase(order.orderId)?.transaction_id !== id) changed();
        const currentConfig = this.postageConfig(order.test);
        if (currentConfig.origin !== config.origin || currentConfig.shipperId !== config.shipperId) {
          refuse("POSTAGE_ACCOUNT_CHANGED", "The postage account changed while Ship checked the last label. Reopen the order before continuing.", 409);
        }
        if (earlier.shipper_id === null || earlier.carrier_origin === null) {
          refuse("LABEL_ACCOUNT_UNVERIFIED", "Ship cannot verify which postage account bought the last label. Check the original purchase in Pitney Bowes; Ship will not buy a replacement.", 409);
        }
        const currentShipFrom = this.meta("ship_from");
        // An approval given while Pitney Bowes could still answer is not one for buying without knowing.
        const approvedUnverified = earlier.retry_unverified === 1;
        if (!confirmation || unverified && !approvedUnverified) {
          if (!currentShipFrom) refuse("NO_SHIP_FROM", `${missed} Add a ship-from address in Settings before reviewing a replacement.`, 409);
          if (!this.readSettings().boxes.length) refuse(missedCode, `${missed} Add a box in Settings before reviewing a replacement.`, 409);
          // Approval is for the current order and return address, not just the carrier's originating account.
          const approval = earlier.retry_version === current.version && earlier.retry_ship_from === currentShipFrom && approvedUnverified === unverified && earlier.retry_id
            ? earlier.retry_id : newTransactionId();
          this.sql.exec("UPDATE purchases SET retry_id = ?, retry_version = ?, retry_ship_from = ?, retry_unverified = ? WHERE transaction_id = ?",
            approval, current.version, currentShipFrom, unverified ? 1 : null, id);
          throw new ServiceError(409, missedCode, unverified ? `${missed} Buy another only if it is not there; Ship's own page for this order asks you to confirm that.` : missed, { retryTransactionId: approval });
        }
        if (!request) return changed();
        const currentSettings = this.readSettings();
        const currentBox = currentSettings.boxes.find(box => box.boxId === request.box.boxId);
        if (!earlier.retry_ship_from || earlier.retry_ship_from !== JSON.stringify(request.from) ||
            currentShipFrom !== earlier.retry_ship_from || JSON.stringify(currentBox) !== JSON.stringify(request.box)) {
          this.sql.exec("UPDATE purchases SET retry_id = NULL, retry_version = NULL, retry_ship_from = NULL, retry_unverified = NULL WHERE transaction_id = ?", id);
          refuse("LABEL_PACKAGE_CHANGED", "Ship-from or box settings changed since you reviewed the replacement. Check the last label again before approving a new one.", 409);
        }
        // Keep the lookup locked through the claim. The replacement is recorded below without yielding.
        // The old transaction id is kept: it is the only way to trace that purchase at Pitney Bowes.
        this.sql.exec(`INSERT INTO replaced_purchases (transaction_id, order_id, version, test, service, box, weight_oz, created_by, created_at, shipper_id, carrier_origin, unverified, replaced_by, replaced_by_uid, replaced_at)
          SELECT transaction_id, order_id, version, test, service, box, weight_oz, created_by, created_at, shipper_id, carrier_origin, ?, ?, ?, ? FROM purchases WHERE transaction_id = ?`,
          unverified ? 1 : 0, transactionId, input.uid, Date.now(), id);
        const claimed = this.sql.exec("DELETE FROM purchases WHERE transaction_id = ? RETURNING transaction_id", id);
        if (claimed.toArray().length === 0) changed();
      } catch (error) {
        // A buy-shaped submit can turn into a check. Never send the owner back to a fresh buy form for its errors.
        const outcome = toOutcome(asServiceError(error));
        return outcome.ok ? outcome : { ...outcome, detail: { ...outcome.detail, labelLookup: true } };
      } finally {
        this.purchaseLookups.delete(id);
      }
    }
    if (!request) return changed();
    // Nothing above may have changed while Ship waited on Pitney Bowes.
    this.refuseIfLabeled(order.orderId);
    if (this.openPurchase(order.orderId)) refuse("LABEL_IN_PROGRESS", "Ship is buying a label for this order right now. Reload the page in a moment.", 409);
    const purchase: Purchase = {
      transaction_id: transactionId, order_id: order.orderId, version: order.version, test: order.test ? 1 : 0, service: request.service,
      box: JSON.stringify(request.box), weight_oz: request.weightOz, state: "pending", created_by: input.uid, created_at: Date.now(),
      retry_id: null, retry_version: null, retry_ship_from: null, shipper_id: config.shipperId, carrier_origin: config.origin,
      retry_unverified: null, lookup_attempts: 0, next_lookup_at: null,
    };
    this.sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at, shipper_id, carrier_origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, purchase.transaction_id, purchase.order_id, purchase.version, purchase.test, purchase.service,
      purchase.box, purchase.weight_oz, purchase.state, purchase.created_by, purchase.created_at, purchase.shipper_id, purchase.carrier_origin);
    this.purchaseWrites.add(purchase.transaction_id);
    try {
      // Set before the purchase is sent, so it is looked up even if this Worker stops before the answer.
      await this.wakeForPurchases().catch(alarmUnavailable);
      let bought: PbLabel;
      try {
        bought = await buy(config, request.shipment(request.service), purchase.transaction_id);
      } catch (error) {
        if (error instanceof PitneyError && error.kind === "unknown") {
          assertPurchaseStateTransition(purchase.state, "unknown");
          this.sql.exec("UPDATE purchases SET state = 'unknown' WHERE transaction_id = ? AND state = 'pending'", purchase.transaction_id);
          await this.wakeForPurchases().catch(alarmUnavailable);
          refuse("PITNEY_BOWES_NO_ANSWER", `Pitney Bowes did not confirm the label${error.detail ? ` (${error.detail})` : ""}, so Ship does not know yet whether it was bought. Check the last label first. Ship does not buy a second label without asking.`, 502);
        }
        this.sql.exec("DELETE FROM purchases WHERE transaction_id = ?", purchase.transaction_id);
        throw error;
      }
      return ok(await this.finishPurchase(purchase, bought), 201);
    } finally {
      this.purchaseWrites.delete(purchase.transaction_id);
    }
  }

  /**
   * Looks up purchases Pitney Bowes never confirmed while it can still say whether they
   * were bought, whether or not anyone opens the order. A label it finds is recorded; a
   * miss or an error waits for the next try. This never buys, replaces or drops a purchase.
   */
  private async syncPurchases(): Promise<void> {
    const due = this.sql.exec<{ transaction_id: string }>(
      `SELECT transaction_id FROM (${OPEN_LOOKUPS}) WHERE due_at <= ? ORDER BY due_at LIMIT ?`, Date.now() - PURCHASE_LOOKUP_WINDOW_MS, Date.now(), PURCHASES_PER_ALARM).toArray();
    for (const { transaction_id: id } of due) {
      // Read again: the owner may have resolved this one while an earlier lookup waited.
      const row = this.sql.exec<Purchase>("SELECT * FROM purchases WHERE transaction_id = ?", id).toArray()[0];
      if (!row || !lookupOpen(row)) continue;
      if (this.purchaseWrites.has(id) || this.purchaseLookups.has(id)) {
        this.sql.exec("UPDATE purchases SET next_lookup_at = ? WHERE transaction_id = ?", Date.now() + IN_FLIGHT_MS, id);
        continue;
      }
      this.purchaseLookups.add(id);
      try {
        // Next time first, so a Worker that stops here does not repeat this lookup at once.
        const now = Date.now(), last = row.created_at + PURCHASE_LAST_LOOKUP_MS;
        const wait = PURCHASE_RETRY_MS[Math.min(row.lookup_attempts, PURCHASE_RETRY_MS.length - 1)]!;
        this.sql.exec("UPDATE purchases SET lookup_attempts = lookup_attempts + 1, next_lookup_at = ? WHERE transaction_id = ?",
          now < last ? Math.min(now + wait, last) : row.created_at + PURCHASE_LOOKUP_WINDOW_MS, id);
        // Throws for an order this Ship does not admit.
        this.readOrder(row.order_id);
        if (row.test && !testUsesSandbox(this.env)) continue;
        const config = this.postageConfig(row.test === 1);
        // Another account's answer says nothing about this purchase.
        if ((row.shipper_id !== null && row.shipper_id !== config.shipperId) || (row.carrier_origin !== null && row.carrier_origin !== config.origin)) continue;
        const found = await findPurchase(config, id);
        if (found) await this.finishPurchase(row, found);
      } catch (error) {
        console.error("ship purchase lookup failed", JSON.stringify({ attempts: row.lookup_attempts, message: error instanceof Error ? error.message : "unknown" }));
      } finally {
        this.purchaseLookups.delete(id);
      }
    }
    await this.wakeForPurchases();
  }

  /** Sets the alarm for the next lookup. Commerce's calls do this too, for purchases left by an earlier version of Ship. */
  private async wakeForPurchases(): Promise<void> {
    const next = this.sql.exec<{ due_at: number | null }>(`SELECT MIN(due_at) AS due_at FROM (${OPEN_LOOKUPS})`, Date.now() - PURCHASE_LOOKUP_WINDOW_MS).one().due_at;
    if (next === null) return;
    this.rememberStoreSiteId();
    await this.wakeAt(Math.max(next, Date.now() + 1000));
  }

  /** Keeps a label Pitney Bowes sold, with a copy of its PDF, and stages events/tracking atomically. */
  private async finishPurchase(purchase: Purchase, bought: PbLabel): Promise<Label> {
    // Parse and validate all label inputs BEFORE any SQL write.
    let parsedBox: Box;
    try {
      parsedBox = JSON.parse(purchase.box) as Box;
    } catch {
      throw new ServiceError(500, "INVALID_PURCHASE_BOX", "Saved purchase box metadata is invalid.");
    }
    if (!parsedBox || typeof parsedBox !== "object" || Array.isArray(parsedBox) || typeof parsedBox.boxId !== "string" || !parsedBox.boxId) {
      throw new ServiceError(500, "INVALID_PURCHASE_BOX", "Saved purchase box metadata is incomplete.");
    }
    if (!(purchase.service in SERVICES)) {
      throw new ServiceError(500, "INVALID_PURCHASE_SERVICE", "Saved purchase service is invalid.");
    }
    const carrier = "USPS";
    const tracking = normalizeTracking(bought.tracking);
    if (!tracking || tracking.length > 64 || NOT_ONE_LINE.test(tracking) || !bought.shipmentId) {
      throw new ServiceError(502, "INVALID_CARRIER_LABEL", "Pitney Bowes returned an invalid label.");
    }
    const boxJson = JSON.stringify(parsedBox);
    const pdfExpiresAt = purchase.created_at + LABEL_PDF_WINDOW_MS;
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    // Preserve the original purchase start time (bounded <= now) so a delayed recovery
    // does not push tracking ownership's scan-skew cutoff past carrier scans from the
    // label's true lifetime.
    const purchaseStartedAt = typeof purchase.created_at === "number" && Number.isFinite(purchase.created_at) && purchase.created_at > 0
      ? Math.min(purchase.created_at, nowMs)
      : nowMs;
    const needTracking = purchase.test !== 1;
    const candidateLabelId = `label_${crypto.randomUUID()}`;

    const committed = this.ctx.storage.transactionSync(() => {
      this.checkIsolation();
      this.rememberStoreSiteId();

      // Idempotent lookup: a prior transaction may already have committed this transaction_id or shipment_id.
      const txnClaim = this.sql.exec<{ label_id: string }>(
        "SELECT label_id FROM label_transactions WHERE transaction_id = ?",
        purchase.transaction_id,
      ).toArray()[0];
      const existingByTxn = txnClaim
        ? this.sql.exec<Record<string, string | number | null>>(
            `SELECT ${LABEL_FIELDS}, length(pdf) AS pdf_len FROM labels WHERE label_id = ?`,
            txnClaim.label_id,
          ).toArray()[0]
        : undefined;
      const existingByShipment = existingByTxn ?? this.sql.exec<Record<string, string | number | null>>(
        `SELECT ${LABEL_FIELDS}, length(pdf) AS pdf_len FROM labels WHERE shipment_id = ?`,
        bought.shipmentId,
      ).toArray()[0];
      if (existingByShipment) {
        this.sql.exec("DELETE FROM purchases WHERE transaction_id = ?", purchase.transaction_id);
        return {
          alreadyCommitted: true as const,
          label: labelFromRow(existingByShipment),
          pdfLen: Number(existingByShipment.pdf_len ?? 0),
        };
      }

      const pendingRow = this.sql.exec<{ transaction_id: string }>(
        "SELECT transaction_id FROM purchases WHERE transaction_id = ? AND state IN ('pending', 'unknown')",
        purchase.transaction_id,
      ).toArray()[0];
      if (!pendingRow) {
        refuse("LABEL_ATTEMPT_CHANGED", "This purchase is no longer pending.", 409);
      }

      this.sql.exec(
        "INSERT INTO label_transactions (transaction_id, label_id) VALUES (?, ?)",
        purchase.transaction_id, candidateLabelId,
      );

      const initialRev = needTracking ? 1 : 0;
      this.sql.exec(
        `INSERT INTO labels (
          label_id, order_id, version, test, service, box, weight_oz, carrier, tracking, pdf, status,
          created_by, created_at, price_cents, shipment_id, pdf_url, pdf_expires_at, transaction_id, tracking_rev, purchased_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'bought', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        candidateLabelId, purchase.order_id, purchase.version, purchase.test, purchase.service, boxJson,
        purchase.weight_oz, carrier, tracking, new Uint8Array(), purchase.created_by, nowIso,
        bought.priceCents, bought.shipmentId, bought.pdfUrl, pdfExpiresAt, purchase.transaction_id, initialRev, purchaseStartedAt,
      );

      const insertedRow = this.sql.exec<Record<string, string | number | null>>(
        `SELECT ${LABEL_FIELDS}, length(pdf) AS pdf_len FROM labels WHERE label_id = ?`,
        candidateLabelId,
      ).toArray()[0];
      if (!insertedRow) {
        throw new Error("failed to persist bought label");
      }

      this.queueLabel({ orderId: purchase.order_id, version: purchase.version, carrier, tracking }, candidateLabelId);
      if (bought.pdfUrl && nowMs < pdfExpiresAt) {
        this.sql.exec(
          "INSERT OR IGNORE INTO label_pdf_work (label_id, attempts, next_at, expires_at, created_at) VALUES (?, 0, ?, ?, ?)",
          candidateLabelId, nowMs + PDF_RETRY_MS[0]!, pdfExpiresAt, nowMs,
        );
      }
      if (needTracking) {
        this.sql.exec(
          `INSERT INTO tracking_work (label_id, tracking, action, attempts, next_at, created_at, tracking_rev)
           VALUES (?, ?, 'add', 0, ?, ?, ?)
           ON CONFLICT (label_id) DO NOTHING`,
          candidateLabelId, tracking, nowMs, purchaseStartedAt, initialRev,
        );
      }
      // Delete the pending purchase row LAST inside the same synchronous transaction.
      this.sql.exec("DELETE FROM purchases WHERE transaction_id = ?", purchase.transaction_id);
      return {
        alreadyCommitted: false as const,
        label: labelFromRow(insertedRow),
        pdfLen: 0,
      };
    });

    // Arm durable alarms immediately after commit (before external PDF download or TrackingIndex RPC)
    // so an eviction during external I/O never strands tracking_work or label_pdf_work.
    let resultLabel = committed.label;
    if (resultLabel.status === "bought" && committed.pdfLen === 0 && bought.pdfUrl && Date.now() < pdfExpiresAt) {
      await this.wakeForLabelPdfs();
    }
    if (needTracking) {
      await this.wakeForTracking();
    }

    // Post-commit external drains (PDF download & TrackingIndex sync).
    if (resultLabel.status === "bought" && committed.pdfLen === 0 && bought.pdfUrl) {
      if (Date.now() < pdfExpiresAt) {
        try {
          const pdf = await downloadPdf(bought.pdfUrl);
          if (pdf.byteLength > 0) {
            this.sql.exec("UPDATE labels SET pdf = ? WHERE label_id = ? AND status = 'bought'", pdf, resultLabel.labelId);
            this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", resultLabel.labelId);
          }
        } catch {
          const current = this.sql.exec<{ status: Label["status"]; pdf_len: number }>(
            "SELECT status, length(pdf) AS pdf_len FROM labels WHERE label_id = ?",
            resultLabel.labelId,
          ).toArray()[0];
          if (!current || current.status !== "bought" || current.pdf_len > 0) {
            this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", resultLabel.labelId);
          } else {
            await this.wakeForLabelPdfs();
          }
        }
      } else {
        await this.queueLabelPdf(resultLabel.labelId, pdfExpiresAt);
      }
      const refreshed = this.labelsFor(purchase.order_id).find(label => label.labelId === resultLabel.labelId);
      if (refreshed) resultLabel = refreshed;
    }
    if (needTracking) await this.syncTracking();
    return resultLabel;
  }

  /** Serializes tracking outbox draining via a single-flight promise + dirty-rerun flag. */
  private async syncTracking(): Promise<void> {
    if (this.trackingSyncInFlight) {
      this.trackingSyncDirty = true;
      return this.trackingSyncInFlight;
    }
    const run = (async () => {
      do {
        this.trackingSyncDirty = false;
        await this.drainTrackingWorkOnce();
      } while (this.trackingSyncDirty);
    })().finally(() => {
      this.trackingSyncInFlight = null;
    });
    this.trackingSyncInFlight = run;
    return run;
  }

  private async drainTrackingWorkOnce(): Promise<void> {
    const now = Date.now();
    const candidates = this.sql.exec<{ label_id: string }>(
      "SELECT label_id FROM tracking_work WHERE next_at <= ? ORDER BY next_at LIMIT ?",
      now, TRACKING_WORK_PER_ALARM,
    ).toArray();
    const site = this.storeSiteId() ?? "";
    for (const candidate of candidates) {
      // Re-read the live tracking_work and label row right before dispatch.
      const row = this.sql.exec<{
        label_id: string;
        tracking: string;
        action: string;
        attempts: number;
        tracking_rev: number;
        work_created_at: number;
        label_status: Label["status"] | null;
        created_at: string | null;
        purchased_at: number | null;
      }>(
        `SELECT w.label_id, w.tracking, w.action, w.attempts, w.tracking_rev, w.created_at AS work_created_at,
                l.status AS label_status, l.created_at, l.purchased_at
         FROM tracking_work w
         LEFT JOIN labels l ON l.label_id = w.label_id
         WHERE w.label_id = ?`,
        candidate.label_id,
      ).toArray()[0];
      if (!row) continue;

      try {
        const index = trackingIndex(this.env);
        if (row.action === "add") {
          if (row.label_status === null) {
            this.sql.exec(
              "DELETE FROM tracking_work WHERE label_id = ? AND action = ? AND tracking_rev = ?",
              row.label_id, row.action, row.tracking_rev,
            );
            continue;
          }
          if (row.label_status === "cancelled") {
            // Never dispatch an `add` for a cancelled label; ensure tombstone exists and clear work row.
            await index.removeOwned({ tracking: row.tracking, site, labelId: row.label_id });
            this.sql.exec(
              "DELETE FROM tracking_work WHERE label_id = ? AND action = ? AND tracking_rev = ?",
              row.label_id, row.action, row.tracking_rev,
            );
            continue;
          }
          const labelCreatedAtMs = row.created_at ? Date.parse(row.created_at) : NaN;
          const timeCandidates = [row.purchased_at, row.work_created_at, labelCreatedAtMs].filter(
            (t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0,
          );
          const createdAtMs = timeCandidates.length > 0 ? Math.min(...timeCandidates) : NaN;
          const outcome = await index.addOwned({
            tracking: row.tracking,
            site,
            labelId: row.label_id,
            ...(Number.isFinite(createdAtMs) ? { createdAt: createdAtMs } : {}),
          });
          if (outcome.status === "deferred") {
            const wait = TRACKING_RETRY_MS[Math.min(row.attempts, TRACKING_RETRY_MS.length - 1)]!;
            this.sql.exec(
              "UPDATE tracking_work SET attempts = attempts + 1, next_at = ? WHERE label_id = ? AND action = ? AND tracking_rev = ?",
              Date.now() + wait, row.label_id, row.action, row.tracking_rev,
            );
            continue;
          }
          if (outcome.status === "conflict" || (outcome.status === "already_exists" && outcome.state === "conflict")) {
            const reason = outcome.status === "conflict" ? outcome.reason : "competing_active_claimants";
            this.sql.exec(
              `INSERT INTO label_tracking_conflicts (label_id, reason, recorded_at)
               VALUES (?, ?, ?)
               ON CONFLICT (label_id) DO UPDATE SET reason = excluded.reason, recorded_at = excluded.recorded_at`,
              row.label_id, reason, Date.now(),
            );
          }
        } else {
          await index.removeOwned({ tracking: row.tracking, site, labelId: row.label_id });
        }
        this.sql.exec(
          "DELETE FROM tracking_work WHERE label_id = ? AND action = ? AND tracking_rev = ?",
          row.label_id, row.action, row.tracking_rev,
        );
      } catch (error) {
        console.error("ship tracking index unreachable", JSON.stringify({ action: row.action, attempts: row.attempts, message: error instanceof Error ? error.message : "unknown" }));
        const wait = TRACKING_RETRY_MS[Math.min(row.attempts, TRACKING_RETRY_MS.length - 1)]!;
        this.sql.exec(
          "UPDATE tracking_work SET attempts = attempts + 1, next_at = ? WHERE label_id = ? AND action = ? AND tracking_rev = ?",
          Date.now() + wait, row.label_id, row.action, row.tracking_rev,
        );
      }
    }
    await this.wakeForTracking();
  }

  private async wakeForTracking(): Promise<void> {
    const next = this.sql.exec<{ next_at: number | null }>("SELECT MIN(next_at) AS next_at FROM tracking_work").one().next_at;
    if (next !== null) await this.wakeAt(Math.max(next, Date.now() + 1000));
  }

  /**
   * Background work for a bought label Ship has no PDF copy of yet: try its
   * persisted Pitney Bowes PDF link again from the alarm, a bounded number of
   * times and only inside that link's own 24 hours, whether or not anyone opens
   * Print. It never buys, looks up or reprints a label; it only downloads that one file.
   */
  private async queueLabelPdf(labelId: string, expiresAt: number): Promise<void> {
    const now = Date.now();
    if (now >= expiresAt) return;
    this.rememberStoreSiteId();
    this.sql.exec("INSERT OR IGNORE INTO label_pdf_work (label_id, attempts, next_at, expires_at, created_at) VALUES (?, 0, ?, ?, ?)",
      labelId, now + PDF_RETRY_MS[0]!, expiresAt, now);
    await this.wakeForLabelPdfs();
  }

  /**
   * When a cancel attempt returns a label from `cancel_pending` back to `bought`,
   * a due alarm run while it was `cancel_pending` may have cleared `label_pdf_work`.
   * Re-queue the background download if the PDF is still missing and its link is live.
   */
  private async restoreLabelPdfWorkIfMissing(labelId: string): Promise<void> {
    const label = this.sql.exec<{ pdf_len: number; pdf_url: string | null; status: Label["status"]; created_at: string; pdf_expires_at: number | null }>(
      "SELECT length(pdf) AS pdf_len, pdf_url, status, created_at, pdf_expires_at FROM labels WHERE label_id = ?", labelId).toArray()[0];
    if (!label || label.status !== "bought" || label.pdf_len > 0 || !label.pdf_url) return;
    const expiresAt = pdfExpiryMs(label.created_at, label.pdf_expires_at);
    if (expiresAt !== null && expiresAt > Date.now()) {
      await this.queueLabelPdf(labelId, expiresAt);
    }
  }

  /** Tries the PDF downloads that are due; what fails waits for the alarm, and nothing is tried after its link expires. */
  private async syncLabelPdfs(): Promise<void> {
    if (!this.isStoreAdmitted()) return;
    const due = this.sql.exec<{ label_id: string; attempts: number; expires_at: number; pdf_url: string | null; status: string | null; created_at: string | null; pdf_expires_at: number | null; pdf_len: number | null }>(
      `SELECT w.label_id, w.attempts, w.expires_at, l.pdf_url, l.status, l.created_at, l.pdf_expires_at, length(l.pdf) AS pdf_len
         FROM label_pdf_work w LEFT JOIN labels l ON l.label_id = w.label_id
        WHERE w.next_at <= ? ORDER BY w.next_at LIMIT ?`, Date.now(), PDFS_PER_ALARM).toArray();
    for (const snapshot of due) {
      const done = () => this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", snapshot.label_id);
      // Re-read the queued row and label state right before this download: while an
      // earlier label's download waited on the network, this one may have been
      // cancelled (which deletes its queue row), printed, or expired. A stale
      // snapshot must never issue the GET.
      const row = this.sql.exec<{ label_id: string; attempts: number; expires_at: number; pdf_url: string | null; status: string | null; created_at: string | null; pdf_expires_at: number | null; pdf_len: number | null }>(
        `SELECT w.label_id, w.attempts, w.expires_at, l.pdf_url, l.status, l.created_at, l.pdf_expires_at, length(l.pdf) AS pdf_len
           FROM label_pdf_work w LEFT JOIN labels l ON l.label_id = w.label_id
          WHERE w.label_id = ?`, snapshot.label_id).toArray()[0];
      if (!row) continue;
      // A cancelled label, one Ship already has the PDF of, or one that is gone needs no download.
      if (!row.pdf_url || row.status !== "bought" || (row.pdf_len ?? 0) > 0) { done(); continue; }
      const labelExpiry = pdfExpiryMs(row.created_at, row.pdf_expires_at);
      const expiresAt = labelExpiry === null ? row.expires_at : Math.min(row.expires_at, labelExpiry);
      if (Date.now() >= expiresAt) { done(); continue; }
      // Re-check store admission right before network I/O; keep queued work intact if removed.
      if (!this.isStoreAdmitted()) return;
      try {
        const pdf = await downloadPdf(row.pdf_url);
        this.sql.exec("UPDATE labels SET pdf = ? WHERE label_id = ? AND status = 'bought'", pdf, row.label_id);
        done();
      } catch (error) {
        console.error("ship label PDF download failed", JSON.stringify({ attempts: row.attempts, message: error instanceof Error ? error.message : "unknown" }));
        const current = this.sql.exec<{ status: Label["status"] }>("SELECT status FROM labels WHERE label_id = ?", row.label_id).toArray()[0];
        const wait = PDF_RETRY_MS[row.attempts + 1];
        if (!current || current.status !== "bought" || wait === undefined || Date.now() >= expiresAt) done();
        else this.sql.exec("UPDATE label_pdf_work SET attempts = attempts + 1, next_at = ? WHERE label_id = ?", Date.now() + wait, row.label_id);
      }
    }
    await this.wakeForLabelPdfs();
  }

  private async wakeForLabelPdfs(): Promise<void> {
    const next = this.sql.exec<{ next_at: number | null }>("SELECT MIN(next_at) AS next_at FROM label_pdf_work").one().next_at;
    if (next !== null) await this.wakeAt(Math.max(next, Date.now() + 1000));
  }

  /**
   * Cancelling a label never changes the Commerce order (order-and-shipping-decisions answer 8).
   * A label from Pitney Bowes (sandbox ones too) is voided there first, and USPS refunds
   * the store's postage account. A practice label has nothing to void.
   *
   * A cancel Pitney Bowes does not confirm (ship#119) leaves the label `cancel_pending`
   * instead of `bought`: it may already be voided, so `listLabels` holds its tracking back
   * from Commerce until pressing Cancel again ("Check cancellation") asks Pitney Bowes
   * once more. A confirmed or already-cancelled answer finishes the cancel. The label
   * returns to `bought`, and its waiting event goes to Commerce, only when Pitney Bowes
   * shows the shipment is still live (the void window has passed). HTTP 401, HTTP 403,
   * and a refusal that does not show that leave `cancel_pending` in place.
   * A cancel that was never sent (Pitney Bowes could not be signed in to, or is not
   * connected) changes nothing, as before.
   */
  async cancelLabel(labelId: string): Promise<Outcome> {
    // Two presses at once share one answer, so Pitney Bowes is asked to void a label only once.
    const running = this.cancels.get(labelId);
    if (running) return running;
    const cancel = this.cancelOnce(labelId).finally(() => this.cancels.delete(labelId));
    this.cancels.set(labelId, cancel);
    return cancel;
  }

  private async cancelOnce(labelId: string): Promise<Outcome> {
    try {
      await this.admitLabel(labelId);
      const row = this.sql.exec<{ order_id: string; version: number; test: number; carrier: string; shipment_id: string | null; tracking: string; created_at: string; status: Label["status"]; delivery_state: string | null }>(
        "SELECT order_id, version, test, carrier, shipment_id, tracking, created_at, status, delivery_state FROM labels WHERE label_id = ? AND status IN ('bought', 'cancel_pending')", labelId).toArray()[0];
      if (!row) refuse("NOT_FOUND", "No label to cancel.", 404);
      // A label USPS has scanned is in use: voiding it would hold back the tracking of a package on its way.
      // One already waiting on a cancellation still gets its check.
      const scanned = row.status === "bought" && row.delivery_state ? SCANNED_STATES[row.delivery_state] : undefined;
      if (scanned) refuse("LABEL_IN_USE", `USPS already has this package (${scanned}), so its label cannot be cancelled. Tracking continues as before.`, 409);
      let refund: string | null = null;
      let currentStatus: Label["status"] = row.status;
      if (row.shipment_id || !row.test) {
        const config = pitneyConfig(this.env);
        if (!config || !row.shipment_id) {
          if (row.status === "cancel_pending") {
            refuse("CANCEL_UNCERTAIN", "Pitney Bowes is not connected to Ship right now, so Ship still cannot confirm whether this label was cancelled. The tracking number stays held back from Commerce. Try Check cancellation again once Pitney Bowes is connected.", 503);
          }
          refuse("POSTAGE_NOT_CONNECTED", "Pitney Bowes is not connected to Ship right now, so the label cannot be cancelled yet.", 503);
        }
        // Persist cancel_pending (and held = 1 on bound AND same-tracking unbound events) BEFORE
        // awaiting Pitney Bowes's DELETE so a stalled reply, concurrent Commerce poll, or Worker
        // restart can never leak voided tracking and held events are skipped in O(1) via index.
        const normCarrier = normalizeCarrier(row.carrier);
        const normTracking = normalizeTracking(row.tracking);
        const bound = this.getBoundEvent(labelId);
        if (currentStatus === "bought") {
          assertLabelStateTransition(currentStatus, "cancel_pending");
          this.sql.exec("UPDATE labels SET status = 'cancel_pending' WHERE label_id = ? AND status = 'bought'", labelId);
          if (bound) {
            this.sql.exec("UPDATE label_events SET held = 1, acked_at = ? WHERE event_id = ? AND retired = 0 AND acked_at IS NULL", ACK_HELD, bound.eventId);
          }
          this.holdTrackUnboundEvents(row.order_id, normCarrier, normTracking);
          currentStatus = "cancel_pending";
        }
        try {
          refund = await voidLabel(config, row.shipment_id);
        } catch (error) {
          if (error instanceof PitneyError && error.kind === "not_started") {
            // Pitney Bowes could not be signed in to before DELETE was sent. Restore
            // `bought` only if the label was `bought` before this attempt; an already
            // `cancel_pending` label stays pending and uncertain.
            if (row.status === "bought") {
              assertLabelStateTransition(currentStatus, "bought");
              this.sql.exec("UPDATE labels SET status = 'bought' WHERE label_id = ? AND status = 'cancel_pending'", labelId);
              if (bound) {
                this.sql.exec("UPDATE label_events SET held = 0, acked_at = CASE WHEN acked_at = ? THEN NULL ELSE acked_at END WHERE event_id = ? AND held = 1", ACK_HELD, bound.eventId);
              }
              this.releaseTrackUnboundHoldsIfClear(row.order_id, normCarrier, normTracking);
              await this.restoreLabelPdfWorkIfMissing(labelId);
              throw error;
            }
            refuse("CANCEL_UNCERTAIN", CANCEL_UNCERTAIN, 503);
          }
          if (error instanceof PitneyError && error.kind === "refused" && error.provesLabelValid) {
            // Pitney Bowes definitively proved this shipment is still live (void window passed).
            assertLabelStateTransition(currentStatus, "bought");
            this.sql.exec("UPDATE labels SET status = 'bought' WHERE label_id = ? AND status = 'cancel_pending'", labelId);
            // Ship retirement/hold writes non-ISO sentinels ('retired'/'held') in acked_at, so a late
            // Commerce ACK overwrites the sentinel with an ISO timestamp and is never cleared or re-delivered.
            if (bound) {
              this.sql.exec("UPDATE label_events SET retired = 0, held = 0, acked_at = NULL WHERE event_id = ? AND (acked_at IS NULL OR acked_at IN (?, ?))", bound.eventId, ACK_HELD, ACK_RETIRED);
              this.sql.exec("UPDATE label_events SET held = 0 WHERE event_id = ? AND held = 1", bound.eventId);
            } else {
              this.recoverUnboundRetiredEvents(row.order_id, row.version, normCarrier, normTracking);
            }
            this.releaseTrackUnboundHoldsIfClear(row.order_id, normCarrier, normTracking);
            await this.restoreLabelPdfWorkIfMissing(labelId);
            throw error;
          }
          // Any unknown/timeout/5xx, 401/403, or ambiguous 4xx refusal keeps cancel_pending
          // persisted so voided tracking is held back until Check cancellation resolves it.
          refuse("CANCEL_UNCERTAIN", CANCEL_UNCERTAIN, 503);
        }
      }
      assertLabelStateTransition(currentStatus, "cancelled");
      const now = new Date().toISOString();
      const nowMs = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.rememberStoreSiteId();
        const updated = this.sql.exec<{ tracking_rev: number }>(
          `UPDATE labels
           SET status = 'cancelled', cancelled_at = ?, refund = ?, tracking_rev = tracking_rev + 1
           WHERE label_id = ? AND status IN ('bought', 'cancel_pending')
           RETURNING tracking_rev`,
          now, refund, labelId,
        ).toArray()[0];
        if (!updated) return;
        // A cancelled label's PDF is never downloaded again.
        this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", labelId);
        // Retire any unacknowledged event for the voided label in O(1) via bound_label_events
        // (using retired = 1 and acked_at = 'retired' sentinel so real Commerce ACKs stay untouched
        // and late ackLabel still records the ISO timestamp). Never scans acknowledged order history.
        const bound = this.getBoundEvent(labelId);
        if (bound) {
          this.sql.exec("UPDATE label_events SET retired = 1, held = 0, acked_at = ? WHERE event_id = ? AND (acked_at IS NULL OR acked_at IN (?, ?))", ACK_RETIRED, bound.eventId, ACK_HELD, ACK_RETIRED);
          this.sql.exec("UPDATE label_events SET held = 0 WHERE event_id = ? AND held = 1", bound.eventId);
        }
        // Retire dead unacked unbound (NULL-id / record_*) rows sharing (order_id, carrier, tracking)
        // in O(1) via pending_unbound_events (0 rows for normal bound purchases), preserving any
        // event belonging to another live unbound bought or cancel_pending label.
        const voidedCarrier = normalizeCarrier(row.carrier);
        const voidedTracking = normalizeTracking(row.tracking);
        this.retireDeadUnboundForTrack(row.order_id, row.version, row.created_at, voidedCarrier, voidedTracking);
        this.releaseTrackUnboundHoldsIfClear(row.order_id, voidedCarrier, voidedTracking);
        if (!row.test) {
          this.sql.exec(
            `INSERT INTO tracking_work (label_id, tracking, action, attempts, next_at, created_at, tracking_rev)
             VALUES (?, ?, 'remove', 0, ?, ?, ?)
             ON CONFLICT (label_id) DO UPDATE SET
               tracking = excluded.tracking,
               action = 'remove',
               attempts = 0,
               next_at = excluded.next_at,
               tracking_rev = excluded.tracking_rev
             WHERE excluded.tracking_rev >= tracking_work.tracking_rev`,
            labelId, row.tracking, nowMs, nowMs, updated.tracking_rev,
          );
        }
      });
      if (!row.test) {
        await this.wakeForTracking();
        await this.syncTracking();
      }
      return ok({ labelId, refund });
    } catch (error) {
      return toOutcome(asServiceError(error));
    }
  }

  /** The order a label belongs to, for going back to its page. */
  async labelOrder(labelId: string): Promise<string | null> {
    this.checkIsolation();
    const orderId = this.sql.exec<{ order_id: string }>("SELECT order_id FROM labels WHERE label_id = ?", labelId).toArray()[0]?.order_id ?? null;
    if (orderId && isolation(this.env) && !(await this.getOrder(orderId))) {
      throw new ServiceError(403, "FORBIDDEN", "label order is not admitted");
    }
    return orderId;
  }

  /** The label's current standing, or null for one this store does not have. */
  async labelStatus(labelId: string): Promise<Label["status"] | null> {
    await this.admitLabel(labelId);
    const row = this.sql.exec<{ status: Label["status"] }>("SELECT status FROM labels WHERE label_id = ?", labelId).toArray()[0];
    return row?.status ?? null;
  }

  /**
   * The label's PDF; "not_ready" when Pitney Bowes's copy could not be downloaded
   * yet, and "expired" when Ship holds no copy, the original link's 24 hours have
   * passed, and Pitney Bowes cannot reprint the shipment (or its three-reprint cap
   * is spent). "cancel_pending" (ship#119) and "cancelled": the label may already
   * be voided or has been voided, so its PDF is never handed out, even to a print
   * link issued before the cancel started; a copy Ship already holds prints at any
   * age for a live bought label with zero carrier calls.
   */
  async labelPdf(labelId: string): Promise<LabelPdfResult> {
    await this.admitLabel(labelId);
    const row = this.sql.exec<{ pdf: ArrayBuffer; pdf_url: string | null; status: Label["status"]; created_at: string; pdf_expires_at: number | null; shipment_id: string | null }>(
      "SELECT pdf, pdf_url, status, created_at, pdf_expires_at, shipment_id FROM labels WHERE label_id = ?", labelId).toArray()[0];
    if (!row) return null;
    if (row.status === "cancel_pending") return "cancel_pending";
    if (row.status === "cancelled") return "cancelled";
    if (row.pdf.byteLength > 0) return row.pdf;
    if (row.status !== "bought") return "not_ready";
    if (!row.pdf_url && !row.shipment_id) return "not_ready";
    const expiresAt = pdfExpiryMs(row.created_at, row.pdf_expires_at);
    if (row.pdf_url && expiresAt !== null && Date.now() < expiresAt) {
      try {
        const pdf = await downloadPdf(row.pdf_url);
        // The download await lets a cancel land meanwhile, so re-read the status before storing or serving the bytes, with no await in between.
        const current = this.currentLabelPdfState(labelId);
        if (!current.bought) return current.result;
        this.sql.exec("UPDATE labels SET pdf = ? WHERE label_id = ? AND status = 'bought'", pdf, labelId);
        this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", labelId);
        return pdf;
      } catch {
        // A concurrent cancel may have landed while the PDF download failed, so re-read status before reporting not_ready or re-queueing.
        const current = this.currentLabelPdfState(labelId);
        if (!current.bought) return current.result;
        if (Date.now() < expiresAt) {
          // Opening Print without luck still leaves the background retry running.
          await this.queueLabelPdf(labelId, expiresAt);
          return "not_ready";
        }
        this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", labelId);
        return this.reprintLabelPdf(labelId);
      }
    }
    this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", labelId);
    return this.reprintLabelPdf(labelId);
  }

  /**
   * Falls back to Pitney Bowes's Reprint Shipment API (GET /v1/shipments/{shipmentId})
   * when a bought label has no local PDF and its original 24-hour link is missing or
   * expired. Never buys a new label, coalesces concurrent requests per label, and
   * enforces Pitney Bowes's three-reprint cap durably in SQLite.
   */
  private reprintLabelPdf(labelId: string): Promise<LabelPdfResult> {
    const running = this.pdfReprints.get(labelId);
    if (running) return running;
    const pending = this.reprintLabelPdfOnce(labelId).finally(() => this.pdfReprints.delete(labelId));
    this.pdfReprints.set(labelId, pending);
    return pending;
  }

  private currentLabelPdfState(labelId: string): { bought: true } | { bought: false; result: LabelPdfResult } {
    const current = this.sql.exec<{ status: Label["status"]; pdf: ArrayBuffer }>(
      "SELECT status, pdf FROM labels WHERE label_id = ?", labelId).toArray()[0];
    if (!current) return { bought: false, result: null };
    if (current.status === "cancel_pending") return { bought: false, result: "cancel_pending" };
    if (current.status === "cancelled") return { bought: false, result: "cancelled" };
    if (current.pdf.byteLength > 0) return { bought: false, result: current.pdf };
    if (current.status !== "bought") return { bought: false, result: "not_ready" };
    return { bought: true };
  }

  private async reprintLabelPdfOnce(labelId: string): Promise<LabelPdfResult> {
    const row = this.sql.exec<{
      pdf: ArrayBuffer;
      status: Label["status"];
      shipment_id: string | null;
      carrier: string;
      pdf_url: string | null;
      created_at: string;
      pdf_expires_at: number | null;
      pdf_reprint_attempts: number | null;
    }>(
      "SELECT pdf, status, shipment_id, carrier, pdf_url, created_at, pdf_expires_at, pdf_reprint_attempts FROM labels WHERE label_id = ?",
      labelId,
    ).toArray()[0];
    if (!row) return null;
    if (row.status === "cancel_pending") return "cancel_pending";
    if (row.status === "cancelled") return "cancelled";
    if (row.pdf.byteLength > 0) return row.pdf;
    if (row.status !== "bought") return "not_ready";
    // Another request may have already persisted a fresh reprint URL while this caller was waiting.
    const currentExpiresAt = pdfExpiryMs(row.created_at, row.pdf_expires_at);
    if (row.pdf_url && currentExpiresAt !== null && Date.now() < currentExpiresAt) {
      try {
        const downloaded = await downloadPdf(row.pdf_url);
        const state = this.currentLabelPdfState(labelId);
        if (!state.bought) return state.result;
        this.sql.exec("UPDATE labels SET pdf = ? WHERE label_id = ? AND status = 'bought'", downloaded, labelId);
        this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", labelId);
        return downloaded;
      } catch {
        const state = this.currentLabelPdfState(labelId);
        if (!state.bought) return state.result;
        if (Date.now() < currentExpiresAt) {
          await this.queueLabelPdf(labelId, currentExpiresAt);
          return "not_ready";
        }
      }
    }
    const attempts = row.pdf_reprint_attempts ?? 0;
    const config = pitneyConfig(this.env);
    if (!row.shipment_id || !config || attempts >= MAX_PDF_REPRINTS) return "expired";
    const nextAttempts = attempts + 1;
    const reprintStartedAt = Date.now();
    // Count the attempt before awaiting Pitney Bowes so an eviction mid-request never exceeds the 3-reprint cap.
    this.sql.exec("UPDATE labels SET pdf_reprint_attempts = ? WHERE label_id = ? AND status = 'bought'", nextAttempts, labelId);
    let doc: PbReprintDocument;
    try {
      doc = await reprintShipment(config, row.shipment_id, row.carrier);
    } catch (error) {
      const state = this.currentLabelPdfState(labelId);
      if (!state.bought) return state.result;
      if (error instanceof PitneyError && error.kind === "not_started") {
        // OAuth failed (or token was rejected with 401) before PB processed the reprint; restore the attempt.
        this.sql.exec("UPDATE labels SET pdf_reprint_attempts = CASE WHEN COALESCE(pdf_reprint_attempts, 0) > 0 THEN pdf_reprint_attempts - 1 ELSE 0 END WHERE label_id = ? AND status = 'bought'", labelId);
        return "not_ready";
      }
      if (error instanceof PitneyError && error.kind === "refused") {
        // PB refused the reprint (404, purged, cancelled, or cap reached); stop retrying and report expired.
        this.sql.exec("UPDATE labels SET pdf_reprint_attempts = ? WHERE label_id = ? AND status = 'bought'", MAX_PDF_REPRINTS, labelId);
        return "expired";
      }
      return nextAttempts >= MAX_PDF_REPRINTS ? "expired" : "not_ready";
    }
    // Re-read status before persisting or downloading a returned PDF URL so a concurrent cancel stops immediately.
    const afterReprint = this.currentLabelPdfState(labelId);
    if (!afterReprint.bought) return afterReprint.result;
    let pdf: Uint8Array;
    if (doc.kind === "bytes") {
      pdf = doc.bytes;
    } else {
      const reprintExpiresAt = reprintStartedAt + LABEL_PDF_WINDOW_MS;
      // Persist the fresh reprint URL and validity deadline before downloading so a transient
      // PDF host failure or Durable Object eviction retries this URL instead of burning another reprint.
      this.sql.exec("UPDATE labels SET pdf_url = ?, pdf_expires_at = ? WHERE label_id = ? AND status = 'bought'", doc.url, reprintExpiresAt, labelId);
      this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", labelId);
      try {
        pdf = await downloadPdf(doc.url);
      } catch {
        const state = this.currentLabelPdfState(labelId);
        if (!state.bought) return state.result;
        if (Date.now() < reprintExpiresAt) {
          await this.queueLabelPdf(labelId, reprintExpiresAt);
          return "not_ready";
        }
        return nextAttempts >= MAX_PDF_REPRINTS ? "expired" : "not_ready";
      }
    }
    // Final synchronous check before persisting or serving bytes so a concurrent cancel is never overwritten.
    const finalState = this.currentLabelPdfState(labelId);
    if (!finalState.bought) return finalState.result;
    this.sql.exec("UPDATE labels SET pdf = ? WHERE label_id = ? AND status = 'bought'", pdf, labelId);
    this.sql.exec("DELETE FROM label_pdf_work WHERE label_id = ?", labelId);
    return pdf;
  }

  /**
   * Keeps one order version from Commerce. A version older than the one Ship
   * already has changes nothing (a late retry); the same or a newer version
   * replaces it, since Commerce sends each product's current weight.
   */
  async receiveOrder(body: unknown, admission: Record<string, unknown> = {}): Promise<Outcome> {
    try {
      assertTuple(this.env, admission);
      const order = { ...parseShipOrder(body), ...tuple(this.env) };
      assertOrder(this.env, order.orderId, order.test);
      this.checkIsolation();
      const now = new Date().toISOString();
      const kept = this.sql.exec<{ version: number }>("SELECT version FROM orders WHERE order_id = ?", order.orderId).toArray()[0];
      if (kept && kept.version > order.version) return ok({ orderId: order.orderId, version: kept.version, ...tuple(this.env) });
      // When the store first sent Ship anything: orders completed before then never get a shipped email.
      this.sql.exec("INSERT OR IGNORE INTO store_meta (key, value) VALUES ('connected_at', ?)", now);
      this.sql.exec(`INSERT INTO orders (order_id, version, record, first_received_at, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (order_id) DO UPDATE SET version = excluded.version, record = excluded.record, updated_at = excluded.updated_at`,
        order.orderId, order.version, JSON.stringify(order), now, now);
      if (order.storeName) this.setMeta("store_name", order.storeName);
      await this.queueShippedEmail(order);
      await this.wakeForEmails();
      await this.wakeForPurchases();
      await this.wakeForTracking();
      await this.wakeForLabelPdfs();
      return ok({ orderId: order.orderId, version: order.version, ...tuple(this.env) });
    } catch (error) {
      return toOutcome(error);
    }
  }

  /**
   * One shipped email per completion: the order id plus the completion time, so a
   * retried or newer version of the same completion never sends twice, and an
   * order moved back to Processing and completed again sends a new one. A completion
   * handed over without an email is settled as sending none, whatever arrives later.
   */
  private async queueShippedEmail(order: ShipOrder): Promise<void> {
    if (isolation(this.env) || order.status !== "completed" || !order.completed) return;
    const completedAt = Date.parse(order.completed.at);
    const connectedAt = Date.parse(this.meta("connected_at") ?? "");
    if (!Number.isFinite(completedAt) || completedAt < connectedAt - BEFORE_CONNECT_MS) return;
    this.rememberStoreSiteId();
    const now = Date.now();
    this.sql.exec(`INSERT OR IGNORE INTO shipped_emails (order_id, completed_at, state, next_at, created_at) VALUES (?, ?, ?, ?, ?)`,
      order.orderId, order.completed.at, order.email === null ? "no_recipient" : "pending", now, now);
  }

  /**
   * Makes sure an alarm is set for waiting emails once sending is set up. Commerce
   * calls Ship on every sync, so emails queued before the deploy set up sending
   * go out on the first call after it does.
   */
  private async wakeForEmails(): Promise<void> {
    if (!this.emailSender()) return;
    const next = this.sql.exec<{ next_at: number | null }>("SELECT MIN(next_at) AS next_at FROM shipped_emails WHERE state = 'pending'").one().next_at;
    if (next !== null) await this.wakeAt(next);
  }

  /** The email binding, once the deploy has set it up; null leaves emails waiting. */
  protected emailSender(): SendEmail | null {
    if (isolation(this.env)) return null;
    return this.env.SHIP_EMAIL_FROM && this.env.EMAIL ? this.env.EMAIL : null;
  }

  private async wakeAt(when: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > when) await this.ctx.storage.setAlarm(when);
  }

  /**
   * Finishes tracking-index work the index was not there for, looks up purchases
   * Pitney Bowes never confirmed while it can still find them, downloads label
   * PDFs Pitney Bowes could not hand over at purchase while their original
   * links still live, then sends the shipped emails that are due and tries
   * failed ones again later. A failed email never changes an order.
   */
  override async alarm(): Promise<void> {
    if (!this.isStoreAdmitted()) return;
    this.checkIsolation();
    await this.advanceBackfill();
    await this.syncTracking();
    await this.syncPurchases();
    await this.syncLabelPdfs();
    const sender = this.emailSender();
    if (!sender) return;
    const now = Date.now();
    const due = this.sql.exec<{ order_id: string; completed_at: string; attempts: number; created_at: number }>(
      "SELECT order_id, completed_at, attempts, created_at FROM shipped_emails WHERE state = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?",
      now, EMAILS_PER_ALARM).toArray();
    const settings = await this.getSettings();
    for (const row of due) {
      const finish = (state: string) => this.sql.exec("UPDATE shipped_emails SET state = ?, sent_at = ? WHERE order_id = ? AND completed_at = ?",
        state, state === "sent" ? Date.now() : null, row.order_id, row.completed_at);
      const order = await this.getOrder(row.order_id);
      // The owner moved the order back to Processing, or completed it again, before the email went out.
      if (!order || order.status !== "completed" || order.completed?.at !== row.completed_at) { finish("superseded"); continue; }
      if (now - row.created_at > EMAIL_MAX_AGE_MS) { finish("expired"); continue; }
      // An order without an email gets none from Ship, TEST orders too: Store emails sends the one shipping email.
      // TEST orders otherwise email the store owner (the reply-to address), never the shopper.
      const to = order.email === null ? null : order.test ? settings.replyTo : order.email;
      if (!to) { finish("no_recipient"); continue; }
      try {
        await sender.send(shippedEmail(order, { to, from: this.env.SHIP_EMAIL_FROM || DEFAULT_FROM, storeName: settings.storeName, replyTo: settings.replyTo }));
        finish("sent");
      } catch (error) {
        console.error("ship shipped email failed", error instanceof Error ? error.message : "unknown");
        const wait = EMAIL_RETRY_MS[row.attempts];
        if (wait === undefined) finish("failed");
        else this.sql.exec("UPDATE shipped_emails SET attempts = attempts + 1, next_at = ? WHERE order_id = ? AND completed_at = ?",
          Date.now() + wait, row.order_id, row.completed_at);
      }
    }
    const next = this.sql.exec<{ next_at: number | null }>("SELECT MIN(next_at) AS next_at FROM shipped_emails WHERE state = 'pending'").one().next_at;
    if (next !== null) await this.wakeAt(Math.max(next, Date.now() + 1000));
  }

  /**
   * The store admin's Shipping page, learned from the Ship plugin's calls
   * (ship-registry-plugin-001, question 4): once known, Commerce's "Create
   * shipping label" lands there instead of on Ship's own page.
   */
  async rememberAdminPage(url: string): Promise<void> {
    this.checkIsolation();
    const now = Date.now();
    const seen = Date.parse(this.meta("admin_page_at") ?? "");
    if (this.meta("admin_page") === url && Number.isFinite(seen) && now - seen < ADMIN_PAGE_TOUCH_MS) return;
    this.setMeta("admin_page", url);
    this.setMeta("admin_page_at", new Date(now).toISOString());
  }

  /**
   * A store admin the plugin has called for (their email, as EmDash attests it),
   * with when they were last seen: Commerce's button is forwarded only for an
   * owner Ship knows as one of the store's admins, so the order it queues can be
   * opened by that same person and nobody else.
   */
  async rememberAdminUser(email: string): Promise<void> {
    this.checkIsolation();
    const now = Date.now();
    const users = this.adminUsers(now);
    const seen = Date.parse(users[email] ?? "");
    if (Number.isFinite(seen) && now - seen < ADMIN_PAGE_TOUCH_MS) return;
    users[email] = new Date(now).toISOString();
    const kept = Object.entries(users).sort(([, a], [, b]) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, ADMIN_USERS_MAX);
    this.setMeta("admin_users", JSON.stringify(Object.fromEntries(kept)));
  }

  /** The store's admins seen in the last week, email to last-seen time. */
  private adminUsers(now: number): Record<string, string> {
    let users: Record<string, string> = {};
    try {
      const parsed: unknown = JSON.parse(this.meta("admin_users") ?? "{}");
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) users = parsed as Record<string, string>;
    } catch {
      users = {};
    }
    return Object.fromEntries(Object.entries(users).filter(([, at]) => typeof at === "string" && now - Date.parse(at) < ADMIN_PAGE_FRESH_MS));
  }

  /**
   * The store admin's Shipping page for this signed-in owner, or null: the page
   * must be fresh (adminPage) and the owner's DinkusKit.com email must be one the
   * plugin has called for in the last week. Anyone else gets Ship's own page.
   */
  async adminPageFor(email: string): Promise<string | null> {
    this.checkIsolation();
    const page = await this.adminPage();
    if (!page) return null;
    return Object.hasOwn(this.adminUsers(Date.now()), adminEmail(email)) ? page : null;
  }

  /**
   * Which order the next Shipping page load in the store admin should open, and
   * for whom: set when Ship forwards Commerce's "Create shipping label" there,
   * read once by that person's next list call, and forgotten after a minute.
   * Each admin has their own waiting order, so two people forwarding at once
   * never erase each other's. False, and nothing queued, when a different order
   * of this admin's is still waiting: a second button press before the first
   * page opened stays on Ship's own page rather than making either order vanish.
   */
  async queueAdminOpen(orderId: string, email: string): Promise<boolean> {
    this.checkIsolation();
    const now = Date.now();
    const waiting = this.adminOpens(now);
    const mine = waiting[adminEmail(email)];
    if (mine && mine.orderId !== orderId) return false;
    waiting[adminEmail(email)] = { orderId, at: now };
    const kept = Object.entries(waiting).sort(([, a], [, b]) => b.at - a.at).slice(0, ADMIN_OPEN_MAX);
    this.setMeta("admin_open", JSON.stringify(Object.fromEntries(kept)));
    return true;
  }

  /** The orders waiting to be opened, email to order, without the stale ones. */
  private adminOpens(now: number): Record<string, { orderId: string; at: number }> {
    let waiting: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(this.meta("admin_open") ?? "{}");
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) waiting = parsed as Record<string, unknown>;
    } catch {
      waiting = {};
    }
    const fresh: Record<string, { orderId: string; at: number }> = {};
    for (const [email, entry] of Object.entries(waiting)) {
      if (typeof entry !== "object" || entry === null) continue;
      const { orderId, at } = entry as { orderId?: unknown; at?: unknown };
      if (typeof orderId === "string" && typeof at === "number" && now - at <= ADMIN_OPEN_MS) fresh[email] = { orderId, at };
    }
    return fresh;
  }

  /**
   * The queued order to open, once, for the admin whose call this is; null when
   * none waits for them, theirs has gone stale, or the call names nobody. Other
   * admins' waiting orders stay for them.
   */
  async takeAdminOpen(email: string | null): Promise<string | null> {
    this.checkIsolation();
    if (email === null || !this.meta("admin_open")) return null;
    const waiting = this.adminOpens(Date.now());
    const mine = waiting[adminEmail(email)];
    if (!mine) return null;
    delete waiting[adminEmail(email)];
    if (Object.keys(waiting).length) this.setMeta("admin_open", JSON.stringify(waiting));
    else this.sql.exec("DELETE FROM store_meta WHERE key = 'admin_open'");
    return (await this.getOrder(mine.orderId)) ? mine.orderId : null;
  }

  /** The store admin's Shipping page, or null while no Ship plugin has called for this store in the last week. */
  async adminPage(): Promise<string | null> {
    this.checkIsolation();
    const seen = Date.parse(this.meta("admin_page_at") ?? "");
    return Number.isFinite(seen) && Date.now() - seen < ADMIN_PAGE_FRESH_MS ? this.meta("admin_page") : null;
  }

  /** Where each completion's shipped email stands, for the owner's order page. */
  async shippedEmailState(orderId: string): Promise<{ state: string; sentAt: number | null } | null> {
    this.checkIsolation();
    const row = this.sql.exec<{ state: string; sent_at: number | null }>(
      "SELECT state, sent_at FROM shipped_emails WHERE order_id = ? ORDER BY created_at DESC LIMIT 1", orderId).toArray()[0];
    return row ? { state: row.state, sentAt: row.sent_at } : null;
  }

  private orderHasAnyLabel(orderId: string): boolean {
    return this.sql.exec<{ n: number }>("SELECT 1 AS n FROM labels WHERE order_id = ? LIMIT 1", orderId).toArray().length > 0;
  }

  private hasAnyTrackLabel(orderId: string, normalizedCarrier: string, normalizedTracking: string): boolean {
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM track_labels
        WHERE order_id = ? AND carrier = ? AND tracking = ?
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking).toArray().length > 0;
  }

  private hasTrackLabelWithStatus(orderId: string, normalizedCarrier: string, normalizedTracking: string, status: Label["status"], version?: number): boolean {
    if (version !== undefined) {
      return this.sql.exec<{ n: number }>(
        `SELECT 1 AS n FROM track_labels
          WHERE order_id = ? AND carrier = ? AND tracking = ? AND status = ? AND version = ?
          LIMIT 1`,
        orderId, normalizedCarrier, normalizedTracking, status, version).toArray().length > 0;
    }
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM track_labels
        WHERE order_id = ? AND carrier = ? AND tracking = ? AND status = ?
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, status).toArray().length > 0;
  }

  private hasNullCancel(orderId: string, normalizedCarrier: string, normalizedTracking: string, version?: number): boolean {
    if (version !== undefined) {
      return this.sql.exec<{ n: number }>(
        `SELECT 1 AS n FROM track_labels INDEXED BY track_labels_ver_cancelled_end
          WHERE order_id = ? AND carrier = ? AND tracking = ? AND status = 'cancelled' AND version = ? AND cancelled_at IS NULL
          LIMIT 1`,
        orderId, normalizedCarrier, normalizedTracking, version).toArray().length > 0;
    }
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM track_labels INDEXED BY track_labels_cancelled_end
        WHERE order_id = ? AND carrier = ? AND tracking = ? AND status = 'cancelled' AND cancelled_at IS NULL
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking).toArray().length > 0;
  }

  private earliestUnboundWithStatus(
    orderId: string,
    version: number,
    normalizedCarrier: string,
    normalizedTracking: string,
    status: "bought" | "cancel_pending",
  ): { labelId: string; createdAt: string } | null {
    const row = this.sql.exec<{ label_id: string; created_at: string }>(
      `SELECT l.label_id, l.created_at FROM track_labels l
        WHERE l.order_id = ? AND l.carrier = ? AND l.tracking = ? AND l.status = ? AND l.version = ?
          AND NOT EXISTS (SELECT 1 FROM bound_label_events b WHERE b.label_id = l.label_id)
        ORDER BY l.created_at ASC LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, status, version).toArray()[0];
    return row ? { labelId: row.label_id, createdAt: row.created_at } : null;
  }

  private hasUnackedBoundBought(orderId: string, version: number, normalizedCarrier: string, normalizedTracking: string): boolean {
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM track_labels l
        JOIN bound_label_events b ON b.label_id = l.label_id
        WHERE l.order_id = ? AND l.carrier = ? AND l.tracking = ? AND l.status = 'bought' AND l.version = ? AND b.acked = 0
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, version).toArray().length > 0;
  }

  private hasSameVerCancelAfter(orderId: string, version: number, normalizedCarrier: string, normalizedTracking: string, createdAt: string): boolean {
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM track_labels INDEXED BY track_labels_ver_cancelled_end
        WHERE order_id = ? AND carrier = ? AND tracking = ? AND status = 'cancelled' AND version = ?
          AND cancelled_at > ?
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, version, createdAt).toArray().length > 0;
  }

  /**
   * Strictly 1-row O(log N) interval-stabbing lookup against disjoint merged cancelled spans
   * (`ver_cancelled_spans` / `track_cancelled_spans`): inspects at most one span regardless of
   * whether `createdAt` precedes all cancellations, follows all cancellations, or sits in a gap.
   */
  private overlapsCancelled(orderId: string, normalizedCarrier: string, normalizedTracking: string, createdAt: string, version?: number): boolean {
    if (version !== undefined) {
      const span = this.sql.exec<{ end_at: string | null }>(
        `SELECT end_at FROM ver_cancelled_spans
          WHERE order_id = ? AND carrier = ? AND tracking = ? AND version = ? AND start_at <= ?
          ORDER BY start_at DESC LIMIT 1`,
        orderId, normalizedCarrier, normalizedTracking, version, createdAt).toArray()[0];
      return span !== undefined && (span.end_at === null || span.end_at >= createdAt);
    }
    const span = this.sql.exec<{ end_at: string | null }>(
      `SELECT end_at FROM track_cancelled_spans
        WHERE order_id = ? AND carrier = ? AND tracking = ? AND start_at <= ?
        ORDER BY start_at DESC LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, createdAt).toArray()[0];
    return span !== undefined && (span.end_at === null || span.end_at >= createdAt);
  }

  private getBoundEvent(labelId: string): { eventId: string; acked: boolean } | null {
    const row = this.sql.exec<{ event_id: string; acked: number }>(
      "SELECT event_id, acked FROM bound_label_events WHERE label_id = ? LIMIT 1", labelId).toArray()[0];
    return row ? { eventId: row.event_id, acked: row.acked !== 0 } : null;
  }

  /**
   * Holds pending unbound events on `(orderId, normalizedCarrier, normalizedTracking)` strictly via
   * `pending_unbound_events` (`pending_unbound_by_track`) followed by integer PK `WHERE seq = ?`
   * updates — never lets SQLite's planner scan `label_events_waiting`'s store-wide NULL bucket.
   */
  private holdTrackUnboundEvents(orderId: string, normalizedCarrier: string, normalizedTracking: string): void {
    const targets = this.sql.exec<{ seq: number }>(
      `SELECT seq FROM pending_unbound_events
        WHERE order_id = ? AND carrier = ? AND tracking = ?`,
      orderId, normalizedCarrier, normalizedTracking).toArray();
    for (const row of targets) {
      this.sql.exec(
        "UPDATE label_events SET held = 1, acked_at = ? WHERE seq = ? AND retired = 0 AND acked_at IS NULL",
        ACK_HELD, row.seq);
    }
  }

  /**
   * Releases held pending unbound events on `(orderId, normalizedCarrier, normalizedTracking)` strictly
   * via `pending_unbound_events` (`pending_unbound_by_track`) followed by integer PK `WHERE seq = ?`
   * updates — never scans `label_events_waiting`'s store-wide `'held'` bucket.
   */
  private releaseTrackUnboundHoldsIfClear(orderId: string, normalizedCarrier: string, normalizedTracking: string): void {
    if (this.sidecarsReady()) {
      if (this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "cancel_pending")) return;
    } else {
      const stillPending = this.sql.exec<{ n: number }>(
        `SELECT 1 AS n FROM labels WHERE order_id = ? AND status = 'cancel_pending'
          AND UPPER(TRIM(carrier, ${SQL_JS_WS})) = ? AND TRIM(tracking, ${SQL_JS_WS}) = ? LIMIT 1`,
        orderId, normalizedCarrier, normalizedTracking).toArray().length > 0;
      if (stillPending) return;
    }
    const targets = this.sql.exec<{ seq: number }>(
      `SELECT seq FROM pending_unbound_events
        WHERE order_id = ? AND carrier = ? AND tracking = ?`,
      orderId, normalizedCarrier, normalizedTracking).toArray();
    for (const row of targets) {
      this.sql.exec(
        "UPDATE label_events SET held = 0, acked_at = NULL WHERE seq = ? AND retired = 0 AND acked_at = ?",
        row.seq, ACK_HELD);
    }
  }

  /**
   * O(1)-memory indexed check (via `unbound_acked_events` + `track_cancelled_spans`) for whether an unbound
   * label created at `minCreatedAt` has already been definitively acknowledged by Commerce strictly
   * outside every cancelled interval on `(orderId, normalizedCarrier, normalizedTracking)`.
   */
  private hasUnboundDeliveryAck(
    orderId: string,
    version: number,
    normalizedCarrier: string,
    normalizedTracking: string,
    minCreatedAt: string,
    hasCancelled: boolean,
  ): boolean {
    if (!hasCancelled) {
      return this.sql.exec<{ n: number }>(
        `SELECT 1 AS n FROM unbound_acked_events
          WHERE order_id = ? AND version = ? AND carrier = ? AND tracking = ? AND created_at >= ?
          LIMIT 1`,
        orderId, version, normalizedCarrier, normalizedTracking, minCreatedAt).toArray().length > 0;
    }
    if (this.hasNullCancel(orderId, normalizedCarrier, normalizedTracking)) return false;
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM unbound_acked_events e
        WHERE e.order_id = ? AND e.version = ? AND e.carrier = ? AND e.tracking = ?
          AND e.created_at >= ?
          AND COALESCE(
            (SELECT CASE WHEN s.end_at IS NULL OR s.end_at >= e.created_at THEN 1 ELSE 0 END
              FROM track_cancelled_spans s
              WHERE s.order_id = e.order_id AND s.carrier = e.carrier AND s.tracking = e.tracking
                AND s.start_at <= e.created_at
              ORDER BY s.start_at DESC LIMIT 1),
            0
          ) = 0
        LIMIT 1`,
      orderId, version, normalizedCarrier, normalizedTracking, minCreatedAt).toArray().length > 0;
  }

  /**
   * O(1)-memory indexed check (via `pending_unbound_events` + `track_cancelled_spans`) for whether an
   * unambiguous unacked NULL-id event exists strictly outside every cancelled interval on the track.
   */
  private hasUnambiguousPendingNull(
    orderId: string,
    version: number,
    normalizedCarrier: string,
    normalizedTracking: string,
    minCreatedAt: string,
  ): boolean {
    if (this.hasNullCancel(orderId, normalizedCarrier, normalizedTracking)) return false;
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM pending_unbound_events e
        WHERE e.order_id = ? AND e.carrier = ? AND e.tracking = ? AND e.version = ? AND e.is_null = 1
          AND e.created_at >= ?
          AND COALESCE(
            (SELECT CASE WHEN s.end_at IS NULL OR s.end_at >= e.created_at THEN 1 ELSE 0 END
              FROM track_cancelled_spans s
              WHERE s.order_id = e.order_id AND s.carrier = e.carrier AND s.tracking = e.tracking
                AND s.start_at <= e.created_at
              ORDER BY s.start_at DESC LIMIT 1),
            0
          ) = 0
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, version, minCreatedAt).toArray().length > 0;
  }

  private hasEarlierPendingNull(
    orderId: string,
    version: number,
    normalizedCarrier: string,
    normalizedTracking: string,
    minCreatedAt: string,
    beforeSeq: number,
  ): boolean {
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM pending_unbound_events
        WHERE order_id = ? AND carrier = ? AND tracking = ? AND version = ? AND is_null = 1
          AND created_at >= ? AND seq < ?
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, version, minCreatedAt, beforeSeq).toArray().length > 0;
  }

  /** O(1) check whether a retired polled unbound event can be recovered for a live unbound bought label. */
  private canRecoverUnboundRetired(
    orderId: string,
    version: number,
    normalizedCarrier: string,
    normalizedTracking: string,
    eventCreatedAt: string,
  ): { recover: boolean; hold: boolean } {
    if (!this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "bought", version)) {
      return { recover: false, hold: false };
    }
    if (this.hasNullCancel(orderId, normalizedCarrier, normalizedTracking, version)) {
      return { recover: false, hold: false };
    }
    const unboundBought = this.earliestUnboundWithStatus(orderId, version, normalizedCarrier, normalizedTracking, "bought");
    if (!unboundBought || isEarlierTimestamp(eventCreatedAt, unboundBought.createdAt)) {
      return { recover: false, hold: false };
    }
    const hasCancelled = this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "cancelled");
    if (hasCancelled && this.hasSameVerCancelAfter(orderId, version, normalizedCarrier, normalizedTracking, unboundBought.createdAt)) {
      if (this.overlapsCancelled(orderId, normalizedCarrier, normalizedTracking, eventCreatedAt, version)) {
        return { recover: false, hold: false };
      }
    }
    if (this.hasUnboundDeliveryAck(orderId, version, normalizedCarrier, normalizedTracking, unboundBought.createdAt, hasCancelled)) {
      return { recover: false, hold: false };
    }
    const pendingOnTrack = this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "cancel_pending");
    return { recover: true, hold: pendingOnTrack };
  }

  /**
   * Un-retires retired unacked unbound events for an unbound legacy label restored via `1070001`
   * in O(1) via `retired_unbound_events` (`retired_unbound_by_track`), never scanning store-wide buckets.
   */
  private recoverUnboundRetiredEvents(orderId: string, version: number, normalizedCarrier: string, normalizedTracking: string): void {
    if (!this.sidecarsReady()) return;
    if (this.hasNullCancel(orderId, normalizedCarrier, normalizedTracking, version)) return;
    const unboundBought = this.earliestUnboundWithStatus(orderId, version, normalizedCarrier, normalizedTracking, "bought");
    if (!unboundBought) return;
    const hasCancelled = this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "cancelled");
    if (this.hasUnboundDeliveryAck(orderId, version, normalizedCarrier, normalizedTracking, unboundBought.createdAt, hasCancelled)) return;
    const requireOutsideSameVer = hasCancelled && this.hasSameVerCancelAfter(orderId, version, normalizedCarrier, normalizedTracking, unboundBought.createdAt);
    const retiredRows = this.sql.exec<{ event_id: string; created_at: string; label_id: string | null; polled_at: string | null }>(
      `SELECT r.event_id, r.created_at, e.label_id, e.polled_at
        FROM retired_unbound_events r
        JOIN label_events e ON e.event_id = r.event_id
        WHERE r.order_id = ? AND r.version = ? AND r.carrier = ? AND r.tracking = ?
        ORDER BY r.seq ASC`,
      orderId, version, normalizedCarrier, normalizedTracking).toArray();
    let unretiredNull = false;
    for (const ev of retiredRows) {
      if (isEarlierTimestamp(ev.created_at, unboundBought.createdAt)) continue;
      if (requireOutsideSameVer && this.overlapsCancelled(orderId, normalizedCarrier, normalizedTracking, ev.created_at, version)) continue;
      if (ev.label_id !== null && ev.label_id.startsWith("record_")) {
        this.sql.exec("UPDATE label_events SET retired = 0, held = 0, acked_at = NULL WHERE event_id = ? AND retired = 1 AND (acked_at IS NULL OR acked_at IN (?, ?))", ev.event_id, ACK_HELD, ACK_RETIRED);
      } else if (ev.label_id === null && (ev.polled_at !== null || !unretiredNull)) {
        this.sql.exec("UPDATE label_events SET retired = 0, held = 0, acked_at = NULL WHERE event_id = ? AND retired = 1 AND (acked_at IS NULL OR acked_at IN (?, ?))", ev.event_id, ACK_HELD, ACK_RETIRED);
        unretiredNull = true;
      }
    }
  }

  /**
   * Retires dead unacked unbound rows for a newly voided `(orderId, normalizedCarrier, normalizedTracking)`
   * using O(1)-indexed `pending_unbound_events` (0 rows on normal bound purchases, never reading acknowledged events).
   * During mid-backfill (`!sidecarsReady()`), scopes retirement strictly so still-bought or cancel_pending
   * events on another version (or an earlier pre-cancel live label on the same version) are never retired.
   */
  private retireDeadUnboundForTrack(
    orderId: string,
    voidedVersion: number,
    voidedCreatedAt: string,
    normalizedCarrier: string,
    normalizedTracking: string,
  ): void {
    if (!this.sidecarsReady()) {
      const waiting = this.sql.exec<{ event_id: string; version: number; created_at: string }>(
        `SELECT event_id, version, created_at FROM pending_unbound_events
          WHERE order_id = ? AND carrier = ? AND tracking = ?
          ORDER BY seq ASC`,
        orderId, normalizedCarrier, normalizedTracking).toArray();
      if (waiting.length === 0) return;
      const orderLabels = this.sql.exec<{ version: number; carrier: string; tracking: string; status: Label["status"]; created_at: string }>(
        "SELECT version, carrier, tracking, status, created_at FROM labels WHERE order_id = ? AND status IN ('bought', 'cancel_pending') ORDER BY created_at ASC",
        orderId).toArray();
      const liveVersions = new Set<number>();
      let earliestLiveOnVoidedVer: string | null = null;
      for (const l of orderLabels) {
        if (normalizeCarrier(l.carrier) !== normalizedCarrier || normalizeTracking(l.tracking) !== normalizedTracking) continue;
        liveVersions.add(l.version);
        if (l.version === voidedVersion && earliestLiveOnVoidedVer === null) {
          earliestLiveOnVoidedVer = l.created_at;
        }
      }
      for (const ev of waiting) {
        if (ev.version !== voidedVersion && liveVersions.has(ev.version)) continue;
        if (ev.version === voidedVersion && earliestLiveOnVoidedVer !== null && isEarlierTimestamp(ev.created_at, voidedCreatedAt)) continue;
        this.sql.exec("UPDATE label_events SET retired = 1, held = 0, acked_at = ? WHERE event_id = ? AND (acked_at IS NULL OR acked_at = ?) AND retired = 0",
          ACK_RETIRED, ev.event_id, ACK_HELD);
      }
      return;
    }
    const candidates = this.sql.exec<{
      seq: number; event_id: string; order_id: string; version: number; carrier: string; tracking: string;
      created_at: string; label_id: string | null; polled_at: string | null; acked_at: string | null;
    }>(
      `SELECT p.seq, p.event_id, p.order_id, p.version, e.carrier, e.tracking, p.created_at, e.label_id, e.polled_at, e.acked_at
        FROM pending_unbound_events p
        JOIN label_events e ON e.event_id = p.event_id
        WHERE p.order_id = ? AND p.carrier = ? AND p.tracking = ?
        ORDER BY p.seq ASC`,
      orderId, normalizedCarrier, normalizedTracking).toArray();
    if (candidates.length === 0) return;
    const deliveredNullVerKeys = new Set<string>();
    for (const ev of candidates) {
      const verdict = this.classifyPendingEvent({ ...ev, bound_status: null }, deliveredNullVerKeys, false);
      if (verdict === "retire") {
        this.sql.exec("UPDATE label_events SET retired = 1, held = 0, acked_at = ? WHERE event_id = ? AND (acked_at IS NULL OR acked_at = ?) AND retired = 0",
          ACK_RETIRED, ev.event_id, ACK_HELD);
      } else if (verdict === "hold") {
        if (ev.acked_at === null) {
          this.sql.exec("UPDATE label_events SET held = 1, acked_at = ? WHERE event_id = ? AND acked_at IS NULL AND retired = 0", ACK_HELD, ev.event_id);
        }
      } else if (ev.acked_at === ACK_HELD) {
        this.sql.exec("UPDATE label_events SET held = 0, acked_at = NULL WHERE event_id = ? AND acked_at = ? AND retired = 0", ev.event_id, ACK_HELD);
      }
    }
  }

  /**
   * Classifies a pending (`retired = 0`) event in strictly O(1) memory per row using indexed
   * sidecar `LIMIT 1` probes (`track_labels`, `bound_label_events`, `unbound_acked_events`,
   * `pending_unbound_events`), never materializing or sorting tracking label history.
   */
  private classifyPendingEvent(
    row: { seq: number; order_id: string; version: number; carrier: string; tracking: string; created_at: string; label_id: string | null; polled_at: string | null; bound_status: Label["status"] | null },
    deliveredNullVerKeys: Set<string>,
    checkEarlierNull: boolean,
  ): "deliver" | "hold" | "retire" {
    if (row.bound_status !== null) {
      if (row.bound_status === "cancel_pending") return "hold";
      if (row.bound_status === "cancelled") return "retire";
      return "deliver";
    }
    const normCarrier = normalizeCarrier(row.carrier);
    const normTracking = normalizeTracking(row.tracking);
    if (this.hasTrackLabelWithStatus(row.order_id, normCarrier, normTracking, "cancel_pending", row.version)) return "hold";
    const hasCancelled = this.hasTrackLabelWithStatus(row.order_id, normCarrier, normTracking, "cancelled");
    const pendingOnTrack = this.hasTrackLabelWithStatus(row.order_id, normCarrier, normTracking, "cancel_pending");
    if (!hasCancelled && pendingOnTrack) return "hold";
    const hasSameVerBought = this.hasTrackLabelWithStatus(row.order_id, normCarrier, normTracking, "bought", row.version);
    if (hasCancelled && !hasSameVerBought) {
      // Cancelled tracking with no bought label on row.version (and no cancel_pending on
      // row.version): permanently dead even if another version on this tracking is pending.
      return "retire";
    }
    if (pendingOnTrack) return "hold";
    if (!hasSameVerBought) return "deliver";
    const verKey = `${row.order_id}\0${row.version}\0${normCarrier}\0${normTracking}`;
    if (hasCancelled) {
      if (this.hasNullCancel(row.order_id, normCarrier, normTracking, row.version)) return "retire";
      const unboundBought = this.earliestUnboundWithStatus(row.order_id, row.version, normCarrier, normTracking, "bought");
      if (!unboundBought) return "retire";
      const requireOutsideSameVer = this.hasSameVerCancelAfter(row.order_id, row.version, normCarrier, normTracking, unboundBought.createdAt);
      const matchesUnbound = !isEarlierTimestamp(row.created_at, unboundBought.createdAt)
        && (!requireOutsideSameVer || !this.overlapsCancelled(row.order_id, normCarrier, normTracking, row.created_at, row.version));
      if (!matchesUnbound || this.hasUnboundDeliveryAck(row.order_id, row.version, normCarrier, normTracking, unboundBought.createdAt, true)) {
        return "retire";
      }
      if (row.label_id === null) {
        if (deliveredNullVerKeys.has(verKey)) return "retire";
        const isUnambiguous = !this.hasNullCancel(row.order_id, normCarrier, normTracking)
          && !this.overlapsCancelled(row.order_id, normCarrier, normTracking, row.created_at);
        if (!isUnambiguous && this.hasUnambiguousPendingNull(row.order_id, row.version, normCarrier, normTracking, unboundBought.createdAt)) {
          return "retire";
        }
        if (checkEarlierNull && this.hasEarlierPendingNull(row.order_id, row.version, normCarrier, normTracking, unboundBought.createdAt, row.seq)) {
          return "retire";
        }
        deliveredNullVerKeys.add(verKey);
      }
      return "deliver";
    }
    const unboundBought = this.earliestUnboundWithStatus(row.order_id, row.version, normCarrier, normTracking, "bought");
    if (!unboundBought && !this.hasUnackedBoundBought(row.order_id, row.version, normCarrier, normTracking)) {
      return "retire";
    }
    if (unboundBought) {
      if (this.hasUnboundDeliveryAck(row.order_id, row.version, normCarrier, normTracking, unboundBought.createdAt, false)) {
        return "retire";
      }
      if (row.label_id === null) {
        if (isEarlierTimestamp(row.created_at, unboundBought.createdAt) || deliveredNullVerKeys.has(verKey)) {
          return "retire";
        }
        if (checkEarlierNull && row.polled_at === null && this.hasEarlierPendingNull(row.order_id, row.version, normCarrier, normTracking, unboundBought.createdAt, row.seq)) {
          return "retire";
        }
        deliveredNullVerKeys.add(verKey);
      }
    }
    return "deliver";
  }

  /**
   * Labels Commerce has not acknowledged, oldest first. A label whose cancellation Pitney
   * Bowes has not confirmed (`cancel_pending`, ship#119) may already be voided, so its
   * event is held back — not retired — until checking the cancellation resolves it: a
   * confirmed cancel retires it, and proof the label is still live lets it go to
   * Commerce again. A check that shows neither leaves the event held back.
   * Events with no such label (older rows included) are delivered as before. Only the rows
   * listed are marked as polled, so a caller that takes eight asks for eight.
   */
  async listLabels(admission: Record<string, unknown> = {}, limit = LABELS_PER_LIST): Promise<Outcome> {
    try {
      assertTuple(this.env, admission);
      this.checkIsolation();
      await this.advanceBackfill();
      await this.wakeForEmails();
      await this.wakeForPurchases();
      await this.wakeForTracking();
      await this.wakeForLabelPdfs();
      const ready = this.sidecarsReady();
      // Select via origin/main's existing label_events_waiting (acked_at, seq) index —
      // acked_at IS NULL skips all Commerce-acked, retired ('retired'), and held ('held') rows in O(1).
      const cursor = this.sql.exec<{ seq: number; event_id: string; order_id: string; version: number; carrier: string; tracking: string; created_at: string; label_id: string | null; retired: number; polled_at: string | null; bound_status: Label["status"] | null }>(
        `SELECT e.seq, e.event_id, e.order_id, e.version, e.carrier, e.tracking, e.created_at, e.label_id, e.retired, e.polled_at, l.status AS bound_status
          FROM label_events e INDEXED BY label_events_waiting
          LEFT JOIN labels l ON l.label_id = e.label_id
          WHERE e.acked_at IS NULL
          ORDER BY e.seq`);
      const rows: { event_id: string; order_id: string; version: number; carrier: string; tracking: string; polled_at: string | null }[] = [];
      const rowEventIds = new Set<string>();
      const deliveredNullVerKeys = new Set<string>();
      const lazyRetire: { eventId: string; orderId: string }[] = [];
      const lazyHold: { eventId: string; orderId: string }[] = [];
      const deferredOrderIds: string[] = [];
      const queueRetire = (row: { event_id: string; order_id: string }): boolean => {
        lazyRetire.push({ eventId: row.event_id, orderId: row.order_id });
        return lazyRetire.length + lazyHold.length + deferredOrderIds.length >= MAX_LAZY_RETIRE_PER_POLL;
      };
      const queueHold = (row: { event_id: string; order_id: string }): boolean => {
        lazyHold.push({ eventId: row.event_id, orderId: row.order_id });
        return lazyRetire.length + lazyHold.length + deferredOrderIds.length >= MAX_LAZY_RETIRE_PER_POLL;
      };
      for (const row of cursor) {
        if (row.retired !== 0) {
          if (queueRetire(row)) break;
          continue;
        }
        if (!ready && row.bound_status === null) {
          if (this.orderHasAnyLabel(row.order_id)) {
            deferredOrderIds.push(row.order_id);
            if (lazyRetire.length + lazyHold.length + deferredOrderIds.length >= MAX_LAZY_RETIRE_PER_POLL) break;
            continue;
          }
          rows.push(row);
          rowEventIds.add(row.event_id);
          if (rows.length >= limit) break;
          continue;
        }
        const verdict = this.classifyPendingEvent(row, deliveredNullVerKeys, false);
        if (verdict === "hold") {
          if (queueHold(row)) break;
          continue;
        }
        if (verdict === "retire") {
          if (queueRetire(row)) break;
          continue;
        }
        rows.push(row);
        rowEventIds.add(row.event_id);
        if (rows.length >= limit) break;
      }
      // Mid-backfill starvation guard: if a prefix of deferred legacy rows hit MAX_LAZY_RETIRE_PER_POLL,
      // serve deliverable bound purchases directly via bound_label_events_deliverable (seq-ordered,
      // excluding acked/held/retired/non-bought rows, zero temp B-tree).
      if (!ready && deferredOrderIds.length > 0 && rows.length < limit) {
        const remaining = limit - rows.length;
        const boundDeliverable = this.sql.exec<{ event_id: string; order_id: string; version: number; carrier: string; tracking: string; polled_at: string | null }>(
          `SELECT e.event_id, e.order_id, e.version, e.carrier, e.tracking, e.polled_at
            FROM bound_label_events b INDEXED BY bound_label_events_deliverable
            JOIN label_events e ON e.event_id = b.event_id
            WHERE b.deliverable = 1
            ORDER BY b.seq ASC LIMIT ?`,
          remaining + rowEventIds.size).toArray();
        for (const row of boundDeliverable) {
          if (rowEventIds.has(row.event_id)) continue;
          rows.push(row);
          rowEventIds.add(row.event_id);
          if (rows.length >= limit) break;
        }
      }
      if (isolation(this.env)) {
        const admitted = new Set<string>();
        const checkAdmitted = (orderId: string) => {
          if (admitted.has(orderId)) return;
          if (!this.readOrder(orderId)) throw new ServiceError(403, "FORBIDDEN", "label order is not admitted");
          admitted.add(orderId);
        };
        for (const row of rows) checkAdmitted(row.order_id);
        for (const item of lazyRetire) checkAdmitted(item.orderId);
        for (const item of lazyHold) checkAdmitted(item.orderId);
        for (const orderId of deferredOrderIds) checkAdmitted(orderId);
      }
      if (lazyRetire.length > 0) {
        for (const item of lazyRetire) {
          this.sql.exec("UPDATE label_events SET retired = 1, held = 0, acked_at = ? WHERE event_id = ? AND acked_at IS NULL", ACK_RETIRED, item.eventId);
        }
      }
      if (lazyHold.length > 0) {
        for (const item of lazyHold) {
          this.sql.exec("UPDATE label_events SET held = 1, acked_at = ? WHERE event_id = ? AND acked_at IS NULL AND retired = 0", ACK_HELD, item.eventId);
        }
      }
      const unpolled = rows.filter(row => row.polled_at === null);
      if (unpolled.length > 0) {
        const polledAt = new Date().toISOString();
        for (const row of unpolled) {
          this.sql.exec("UPDATE label_events SET polled_at = ? WHERE event_id = ? AND polled_at IS NULL", polledAt, row.event_id);
        }
      }
      return ok(rows.map(row => ({ eventId: row.event_id, orderId: row.order_id, version: row.version, carrier: row.carrier.trim(), tracking: normalizeTracking(row.tracking), ...tuple(this.env) })));
    } catch (error) { return toOutcome(error); }
  }

  /** Commerce picked the label up. Legacy unknown IDs remain idempotent; isolation requires an admitted event. */
  async ackLabel(body: unknown, admission: Record<string, unknown> = {}): Promise<Outcome> {
    try {
      assertTuple(this.env, admission);
      if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ServiceError(400, "INVALID_INPUT", "body must be a JSON object");
      const eventId = (body as Record<string, unknown>).eventId;
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) throw new ServiceError(400, "INVALID_INPUT", "eventId must be a label event id");
      this.checkIsolation();
      if (isolation(this.env)) {
        const event = this.sql.exec<{ order_id: string }>("SELECT order_id FROM label_events WHERE event_id = ?", eventId).toArray()[0];
        if (!event || !this.readOrder(event.order_id)) throw new ServiceError(403, "FORBIDDEN", "label event is not admitted");
      }
      this.sql.exec("UPDATE label_events SET acked_at = ? WHERE event_id = ? AND (acked_at IS NULL OR acked_at IN (?, ?))",
        new Date().toISOString(), eventId, ACK_HELD, ACK_RETIRED);
      return ok({ eventId, ...tuple(this.env) });
    } catch (error) {
      return toOutcome(error);
    }
  }

  private readOrder(orderId: string): ShipOrder | null {
    this.checkIsolation();
    const row = this.sql.exec<{ record: string }>("SELECT record FROM orders WHERE order_id = ?", orderId).toArray()[0];
    const order = row ? JSON.parse(row.record) as ShipOrder : null;
    if (order) this.admitStoredOrder(order);
    return order;
  }

  /** The order as Ship last received it, or null. */
  async getOrder(orderId: string): Promise<ShipOrder | null> {
    return this.readOrder(orderId);
  }

  /**
   * Queues a bought label for Commerce. The label page calls this once Pitney
   * Bowes confirms a purchase; carrier and tracking fit Commerce's 64-character,
   * single-line limit.
   */
  async recordLabel(label: Omit<LabelEvent, "eventId">): Promise<LabelEvent> {
    return this.queueLabel(label, `record_${crypto.randomUUID()}`, true);
  }

  private hasUndeliveredUnboundOnVersion(
    orderId: string,
    version: number,
    normalizedCarrier: string,
    normalizedTracking: string,
    status: "bought" | "cancel_pending",
    hasCancelled: boolean,
  ): boolean {
    if (!hasCancelled) {
      return this.sql.exec<{ n: number }>(
        `SELECT 1 AS n FROM track_labels l
          WHERE l.order_id = ? AND l.carrier = ? AND l.tracking = ? AND l.status = ? AND l.version = ?
            AND NOT EXISTS (SELECT 1 FROM bound_label_events b WHERE b.label_id = l.label_id)
            AND NOT EXISTS (
              SELECT 1 FROM unbound_acked_events e
                WHERE e.order_id = l.order_id AND e.version = l.version AND e.carrier = l.carrier AND e.tracking = l.tracking
                  AND e.created_at >= l.created_at
            )
          LIMIT 1`,
        orderId, normalizedCarrier, normalizedTracking, status, version).toArray().length > 0;
    }
    if (this.hasNullCancel(orderId, normalizedCarrier, normalizedTracking)) {
      return this.earliestUnboundWithStatus(orderId, version, normalizedCarrier, normalizedTracking, status) !== null;
    }
    return this.sql.exec<{ n: number }>(
      `SELECT 1 AS n FROM track_labels l
        WHERE l.order_id = ? AND l.carrier = ? AND l.tracking = ? AND l.status = ? AND l.version = ?
          AND NOT EXISTS (SELECT 1 FROM bound_label_events b WHERE b.label_id = l.label_id)
          AND NOT EXISTS (
            SELECT 1 FROM unbound_acked_events e
              WHERE e.order_id = l.order_id AND e.version = l.version AND e.carrier = l.carrier AND e.tracking = l.tracking
                AND e.created_at >= l.created_at
                AND COALESCE(
                  (SELECT CASE WHEN s.end_at IS NULL OR s.end_at >= e.created_at THEN 1 ELSE 0 END
                    FROM track_cancelled_spans s
                    WHERE s.order_id = e.order_id AND s.carrier = e.carrier AND s.tracking = e.tracking
                      AND s.start_at <= e.created_at
                    ORDER BY s.start_at DESC LIMIT 1),
                  0
                ) = 0
          )
        LIMIT 1`,
      orderId, normalizedCarrier, normalizedTracking, status, version).toArray().length > 0;
  }

  private shouldRetireSyntheticReplay(orderId: string, version: number, normalizedCarrier: string, normalizedTracking: string): boolean {
    if (!this.sidecarsReady()) return false;
    if (!this.hasAnyTrackLabel(orderId, normalizedCarrier, normalizedTracking)) return false;
    const hasCancelled = this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "cancelled");
    const hasSameVerPending = this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "cancel_pending", version);
    const hasSameVerBought = this.hasTrackLabelWithStatus(orderId, normalizedCarrier, normalizedTracking, "bought", version);
    if (!hasSameVerPending && !hasSameVerBought) return hasCancelled;
    if (hasCancelled) {
      if (hasSameVerPending && this.hasUndeliveredUnboundOnVersion(orderId, version, normalizedCarrier, normalizedTracking, "cancel_pending", true)) {
        return false;
      }
      if (hasSameVerBought && !this.hasNullCancel(orderId, normalizedCarrier, normalizedTracking, version)
        && this.hasUndeliveredUnboundOnVersion(orderId, version, normalizedCarrier, normalizedTracking, "bought", true)) {
        return false;
      }
      return true;
    }
    if (hasSameVerPending) return false;
    if (this.hasUnackedBoundBought(orderId, version, normalizedCarrier, normalizedTracking)) return false;
    return !this.hasUndeliveredUnboundOnVersion(orderId, version, normalizedCarrier, normalizedTracking, "bought", false);
  }

  private queueLabel(label: Omit<LabelEvent, "eventId">, labelId: string, synthetic = false): LabelEvent {
    this.checkIsolation();
    const carrier = label.carrier.trim();
    const tracking = normalizeTracking(label.tracking);
    for (const value of [carrier, tracking]) {
      if (!value || value.length > 64 || NOT_ONE_LINE.test(value)) throw new Error("carrier and tracking must be one line of at most 64 characters");
    }
    if (isolation(this.env)) {
      const row = this.sql.exec<{ record: string }>("SELECT record FROM orders WHERE order_id = ?", label.orderId).toArray()[0];
      if (!row) throw new ServiceError(403, "FORBIDDEN", "label order is not admitted");
      this.admitStoredOrder(JSON.parse(row.record) as ShipOrder);
    }
    const now = new Date().toISOString();
    const event = { eventId: `lbl_${crypto.randomUUID()}`, ...label, carrier, tracking, ...tuple(this.env) };
    // Synthetic replays for a tracking number with a confirmed cancelled label (or an already-delivered
    // same-version label on fresh tracking) are stored retired immediately (retired = 1, acked_at = 'retired').
    const normCarrier = normalizeCarrier(carrier);
    const retireReplay = synthetic && this.shouldRetireSyntheticReplay(label.orderId, label.version, normCarrier, tracking);
    const holdReplay = !retireReplay && synthetic && this.sidecarsReady() && this.hasTrackLabelWithStatus(label.orderId, normCarrier, tracking, "cancel_pending");
    const initialAckedAt = retireReplay ? ACK_RETIRED : (holdReplay ? ACK_HELD : null);
    this.persistSidecarsReady();
    this.sql.exec("INSERT INTO label_events (event_id, order_id, version, carrier, tracking, created_at, acked_at, label_id, retired, held) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      event.eventId, event.orderId, event.version, event.carrier, event.tracking, now, initialAckedAt, labelId, retireReplay ? 1 : 0, holdReplay ? 1 : 0);
    return event;
  }
}
