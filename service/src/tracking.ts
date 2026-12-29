import { DurableObject } from "cloudflare:workers";
import { deliveryFromScan, scanTime, TRACKING_NUMBER, type Delivery } from "./delivery.js";
import { ServiceError } from "./errors.js";
import { allowedStoreIds, assertSite } from "./isolation.js";
import { pitneyConfig, trackParcel } from "./pitney.js";
import type { StoreShipping } from "./store.js";

/**
 * Where a tracking number leads (GrillTrack ship-tracking-001). Pitney Bowes's
 * updates arrive at one address for DinkusKit's whole developer account and name
 * only the tracking number, so Ship keeps a composite-keyed index from
 * (tracking, site, label_id) to lifecycle state, suspends cross-claimant
 * conflicts fail-closed, admits webhook batches into a durable inbox before
 * calling any store, and re-verifies ownership before every dispatch.
 */
export const PB_TRACKING_PATH = "/v1/tracking/pitney";
/** How long Ship keeps asking after a label that never reports delivered. */
export const TRACK_DAYS = 60;
/** Allowed clock skew when rejecting carrier scans that predate label creation. */
export const SCAN_SKEW_MS = 5 * 60_000;
/** Labels asked about per daily check; the rest continue via alarm. */
const CHECK_LIMIT = 500;
/** Bounded batch per Worker/alarm invocation so subrequests stay strictly under 50 (Workers Free safe). */
export const CHECK_BATCH_LIMIT = 10;
export const INBOX_BATCH_LIMIT = 20;
export const RECONCILE_BATCH_LIMIT = 15;
const MAX_EVENTS = 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const INBOX_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000];
const MAX_INBOX_ATTEMPTS = 8;
const RECONCILE_RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 12 * 3_600_000];
const MAX_RECONCILE_ATTEMPTS = 8;

export const trackingIndex = (env: Env) => env.SHIP_TRACKING.get(env.SHIP_TRACKING.idFromName("pitney-bowes"));

export type TrackedState =
  | "active"
  | "active-unverified"
  | "done"
  | "expired"
  | "cancelled"
  | "conflict"
  | "legacy-done";

export interface Tracked { tracking: string; site: string; labelId: string }
export interface TrackedOwnedInput extends Tracked { createdAt?: number }
export interface TrackedWithCreatedAt extends Tracked { createdAt: number }

export type AddOwnedOutcome =
  | { status: "added"; tracking: string; site: string; labelId: string; state: "active" }
  | { status: "already_exists"; tracking: string; site: string; labelId: string; state: TrackedState }
  | { status: "deferred"; tracking: string; site: string; labelId: string; state: "active-unverified"; reason: string }
  | { status: "conflict"; tracking: string; site: string; labelId: string; state: "conflict"; reason: string };

export type DispatchVerification =
  | { ok: true; entry: TrackedWithCreatedAt }
  | { ok: false; disposition: "suspended" | "terminal" | "unknown" | "stale_scan" | "unverified"; reason: string };

export interface WebhookBatchItemInput {
  valid: boolean;
  tracking: string;
  status: string;
  eventTime: string;
  payloadDigest: string;
  delivery: Delivery | null;
  eventAtMs: number | null;
}

export interface WebhookResponseItem {
  statusCode: number;
  errors: { message: string }[];
}

export interface TrackingReconciliationClaim {
  tracking: string;
  labelId: string;
  status: "bought" | "cancel_pending" | "cancelled";
  deliveryState: Delivery["state"] | null;
  createdAt: number;
}

export type ReconcilePhase = "all" | "terminal_and_orphans" | "live";

export interface TrackingMetrics {
  inboxPending: number;
  inboxHeld: number;
  inboxDeadLetter: number;
  oldestInboxAgeMs: number | null;
  activeSuspensions: number;
  conflictRecords: number;
  trackedActive: number;
  trackedUnverified: number;
}

type TrackedRow = {
  tracking: string;
  site: string;
  label_id: string;
  state: TrackedState;
  created_at: number;
  checked_at: number;
  done: number;
  updated_at: number;
  state_reason: string | null;
};

interface CronPollState {
  sweepAt: number;
  allowedSites: string[] | null;
}

interface ReconcileSweepState {
  phase: "terminal_and_orphans" | "live";
  pendingSites: string[];
  completedPass1: string[];
  allowedSites: string[] | null;
}

type ReconcileBackoffMap = Record<string, { attempts: number; nextAt: number }>;
type ReconcileDeferredMap = Record<string, string[]>;

export interface ReconcileBatchSummary {
  sitesReconciled: number;
  promoted: number;
  conflicts: number;
  terminalRecorded: number;
  orphanedCancelled: number;
  subrequestsUsed: number;
  hasMore: boolean;
}

function safeAllowedStoreIds(env: Env): string[] | null {
  try {
    return allowedStoreIds(env);
  } catch {
    return [];
  }
}

const TERMINAL_STATES = new Set<TrackedState>(["done", "expired", "cancelled", "legacy-done"]);

function createOptionBTables(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS tracked (
    tracking TEXT NOT NULL,
    site TEXT NOT NULL,
    label_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL,
    checked_at INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    state_reason TEXT,
    PRIMARY KEY (tracking, site, label_id)
  )`);
  sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS tracked_one_active ON tracked (tracking) WHERE state IN ('active', 'active-unverified')");
  sql.exec("CREATE INDEX IF NOT EXISTS tracked_active_due ON tracked (checked_at, created_at) WHERE state = 'active'");
  sql.exec("CREATE INDEX IF NOT EXISTS tracked_active_site_due ON tracked (site, checked_at, created_at) WHERE state = 'active'");
  sql.exec("CREATE INDEX IF NOT EXISTS tracked_site_state ON tracked (site, state)");

  sql.exec(`CREATE TABLE IF NOT EXISTS tracking_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);

  sql.exec(`CREATE TABLE IF NOT EXISTS tracking_suspensions (
    tracking TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    claimants_json TEXT NOT NULL,
    suspended_at INTEGER NOT NULL,
    cleared_at INTEGER,
    cleared_by TEXT
  )`);

  sql.exec(`CREATE TABLE IF NOT EXISTS tracking_conflicts (
    conflict_id TEXT PRIMARY KEY,
    tracking TEXT NOT NULL,
    existing_site TEXT NOT NULL,
    existing_label_id TEXT NOT NULL,
    incoming_site TEXT NOT NULL,
    incoming_label_id TEXT NOT NULL,
    detected_at INTEGER NOT NULL,
    detail TEXT
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS tracking_conflicts_by_tracking ON tracking_conflicts (tracking, detected_at)");

  sql.exec(`CREATE TABLE IF NOT EXISTS webhook_receipts (
    tracking TEXT NOT NULL,
    status TEXT NOT NULL,
    event_time TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    disposition TEXT NOT NULL,
    site TEXT,
    label_id TEXT,
    http_status INTEGER NOT NULL,
    message TEXT,
    admitted_at INTEGER NOT NULL,
    PRIMARY KEY (tracking, status, event_time, payload_digest)
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS webhook_receipts_by_key ON webhook_receipts (tracking, status, event_time)");

  sql.exec(`CREATE TABLE IF NOT EXISTS webhook_inbox (
    inbox_id TEXT PRIMARY KEY,
    tracking TEXT NOT NULL,
    status TEXT NOT NULL,
    event_time TEXT NOT NULL,
    payload_digest TEXT NOT NULL,
    site TEXT NOT NULL,
    label_id TEXT NOT NULL,
    delivery_json TEXT NOT NULL,
    event_at_ms INTEGER,
    state TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_error TEXT
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS webhook_inbox_due ON webhook_inbox (state, next_at, created_at)");
}

/**
 * Initializes or upgrades TrackingIndex SQLite storage to Option B's composite-keyed
 * lifecycle schema. Safe and idempotent across repeated boots and interrupted upgrades.
 */
export function initializeTrackingSchema(sql: SqlStorage, runSync?: <T>(fn: () => T) => T): void {
  const exec = () => {
    const columns = sql.exec<{ name: string; pk: number }>("SELECT name, pk FROM pragma_table_info('tracked')").toArray();
    if (columns.length > 0 && !columns.some(col => col.name === "state")) {
      const now = Date.now();
      sql.exec("DROP INDEX IF EXISTS tracked_open");
      sql.exec("DROP INDEX IF EXISTS tracked_open_site");
      sql.exec("ALTER TABLE tracked RENAME TO tracked_legacy");
      createOptionBTables(sql);
      sql.exec(
        `INSERT OR IGNORE INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, updated_at, state_reason)
         SELECT tracking, site, label_id,
           CASE WHEN done != 0 THEN 'legacy-done' ELSE 'active-unverified' END,
           created_at, checked_at, CASE WHEN done != 0 THEN 1 ELSE 0 END, ?, 'migrated_v1'
         FROM tracked_legacy`,
        now,
      );
      sql.exec("DROP TABLE tracked_legacy");
    } else {
      createOptionBTables(sql);
    }
  };
  if (runSync) runSync(exec);
  else exec();
}

export class TrackingIndex extends DurableObject<Env> {
  private sql: SqlStorage;
  private inboxDrainInFlight: Promise<{ delivered: number; held: number; closed: number; failed: number }> | null = null;
  private reconcileInFlight: Promise<ReconcileBatchSummary> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    initializeTrackingSchema(this.sql, fn => this.ctx.storage.transactionSync(fn));
  }

  private isSuspendedSync(tracking: string): boolean {
    return this.sql.exec<{ tracking: string }>(
      "SELECT tracking FROM tracking_suspensions WHERE tracking = ? AND cleared_at IS NULL",
      tracking,
    ).toArray().length > 0;
  }

  private recordConflictSync(
    tracking: string,
    existingSite: string,
    existingLabelId: string,
    incomingSite: string,
    incomingLabelId: string,
    reason: string,
    claimants: { site: string; labelId: string; state: string }[],
    now: number,
  ): void {
    const conflictId = `conf_${crypto.randomUUID()}`;
    this.sql.exec(
      `INSERT INTO tracking_suspensions (tracking, reason, claimants_json, suspended_at, cleared_at, cleared_by)
       VALUES (?, ?, ?, ?, NULL, NULL)
       ON CONFLICT (tracking) DO UPDATE SET
         reason = excluded.reason,
         claimants_json = excluded.claimants_json,
         suspended_at = CASE WHEN tracking_suspensions.cleared_at IS NULL THEN tracking_suspensions.suspended_at ELSE excluded.suspended_at END,
         cleared_at = NULL,
         cleared_by = NULL`,
      tracking, reason, JSON.stringify(claimants), now,
    );
    this.sql.exec(
      `INSERT INTO tracking_conflicts (conflict_id, tracking, existing_site, existing_label_id, incoming_site, incoming_label_id, detected_at, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      conflictId, tracking, existingSite, existingLabelId, incomingSite, incomingLabelId, now, reason,
    );
    console.error("ship tracking conflict", JSON.stringify({
      conflictId, tracking, existingSite, existingLabelId, incomingSite, incomingLabelId, reason,
    }));
  }

  private addOwnedSync(entry: TrackedOwnedInput): AddOwnedOutcome {
    const now = Date.now();
    const createdAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt) ? entry.createdAt : now;
    const cutoff = now - TRACK_DAYS * 86_400_000;

    const existing = this.sql.exec<TrackedRow>(
      "SELECT * FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?",
      entry.tracking, entry.site, entry.labelId,
    ).toArray()[0];
    if (existing) {
      if (existing.state === "active-unverified") {
        const suspended = this.isSuspendedSync(entry.tracking);
        const others = this.sql.exec<TrackedRow>(
          `SELECT * FROM tracked
           WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict')
             AND NOT (site = ? AND label_id = ?)`,
          entry.tracking, entry.site, entry.labelId,
        ).toArray();
        if (suspended || others.length > 0) {
          // Quarantine competing claimants and pause webhook/poll tracking updates until resolved via resolveConflictOwned.
          const reason = suspended ? "tracking_suspended" : "competing_active_claimants";
          this.sql.exec(
            `UPDATE tracked
             SET state = 'conflict', done = 0, updated_at = ?, state_reason = ?
             WHERE tracking = ? AND (state IN ('active', 'active-unverified') OR (site = ? AND label_id = ?))`,
            now, reason, entry.tracking, entry.site, entry.labelId,
          );
          const first = others[0];
          const claimants = [
            ...others.map(o => ({ site: o.site, labelId: o.label_id, state: "conflict" })),
            { site: entry.site, labelId: entry.labelId, state: "conflict" },
          ];
          this.recordConflictSync(
            entry.tracking,
            first?.site ?? "",
            first?.label_id ?? "",
            entry.site,
            entry.labelId,
            reason,
            claimants,
            now,
          );
          return { status: "conflict", tracking: entry.tracking, site: entry.site, labelId: entry.labelId, state: "conflict", reason };
        }
        const promotedCreatedAt = typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
          ? Math.min(existing.created_at, entry.createdAt)
          : existing.created_at;
        this.sql.exec(
          `UPDATE tracked
           SET state = 'active', done = 0, created_at = ?, updated_at = ?, state_reason = 'verified_by_owner'
           WHERE tracking = ? AND site = ? AND label_id = ? AND state = 'active-unverified'`,
          promotedCreatedAt, now, entry.tracking, entry.site, entry.labelId,
        );
        return { status: "added", tracking: entry.tracking, site: entry.site, labelId: entry.labelId, state: "active" };
      }
      return {
        status: "already_exists",
        tracking: entry.tracking,
        site: entry.site,
        labelId: entry.labelId,
        state: existing.state,
      };
    }

    if (this.isSuspendedSync(entry.tracking)) {
      const prior = this.sql.exec<{ site: string; label_id: string; state: TrackedState }>(
        "SELECT site, label_id, state FROM tracked WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict') LIMIT 1",
        entry.tracking,
      ).toArray()[0];
      this.sql.exec(
        `INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, updated_at, state_reason)
         VALUES (?, ?, ?, 'conflict', ?, 0, 0, ?, 'tracking_suspended')`,
        entry.tracking, entry.site, entry.labelId, createdAt, now,
      );
      const claimants = this.sql.exec<{ site: string; label_id: string; state: string }>(
        "SELECT site, label_id, state FROM tracked WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict')",
        entry.tracking,
      ).toArray().map(r => ({ site: r.site, labelId: r.label_id, state: r.state }));
      this.recordConflictSync(
        entry.tracking,
        prior?.site ?? "",
        prior?.label_id ?? "",
        entry.site,
        entry.labelId,
        "tracking_suspended",
        claimants,
        now,
      );
      return { status: "conflict", tracking: entry.tracking, site: entry.site, labelId: entry.labelId, state: "conflict", reason: "tracking_suspended" };
    }

    // Only expire an old incumbent when unsuspended (checked above).
    this.sql.exec(
      `UPDATE tracked
       SET state = 'expired', done = 1, updated_at = ?, state_reason = 'expired_before_reuse'
       WHERE tracking = ? AND state IN ('active', 'active-unverified') AND created_at < ?`,
      now, entry.tracking, cutoff,
    );

    const competing = this.sql.exec<TrackedRow>(
      "SELECT * FROM tracked WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict')",
      entry.tracking,
    ).toArray();

    if (competing.length === 0) {
      this.sql.exec(
        `INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, updated_at, state_reason)
         VALUES (?, ?, ?, 'active', ?, 0, 0, ?, NULL)`,
        entry.tracking, entry.site, entry.labelId, createdAt, now,
      );
      return { status: "added", tracking: entry.tracking, site: entry.site, labelId: entry.labelId, state: "active" };
    }

    // Never quarantine when the only competing row is an unverified migration row: defer until
    // that store reconciles its provisional row (Pass 1 terminal/orphan or Pass 2 confirmed live).
    if (competing.every(c => c.state === "active-unverified")) {
      this.recordDeferredReconcileSync(entry.site, entry.tracking);
      return {
        status: "deferred",
        tracking: entry.tracking,
        site: entry.site,
        labelId: entry.labelId,
        state: "active-unverified",
        reason: "awaiting_provisional_reconciliation",
      };
    }

    // Fail closed on confirmed competing claimants: quarantine all non-terminal rows and
    // pause webhook/poll tracking updates until cleared via resolveConflictOwned.
    this.sql.exec(
      `UPDATE tracked
       SET state = 'conflict', done = 0, updated_at = ?, state_reason = 'competing_active_claimants'
       WHERE tracking = ? AND state IN ('active', 'active-unverified')`,
      now, entry.tracking,
    );
    this.sql.exec(
      `INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, updated_at, state_reason)
       VALUES (?, ?, ?, 'conflict', ?, 0, 0, ?, 'competing_active_claimants')`,
      entry.tracking, entry.site, entry.labelId, createdAt, now,
    );
    const first = competing[0]!;
    const claimants = [
      ...competing.map(c => ({ site: c.site, labelId: c.label_id, state: "conflict" })),
      { site: entry.site, labelId: entry.labelId, state: "conflict" },
    ];
    this.recordConflictSync(
      entry.tracking,
      first.site,
      first.label_id,
      entry.site,
      entry.labelId,
      "competing_active_claimants",
      claimants,
      now,
    );
    return { status: "conflict", tracking: entry.tracking, site: entry.site, labelId: entry.labelId, state: "conflict", reason: "competing_active_claimants" };
  }

  /** Registers an owned label atomically; quarantines cross-owner conflicts instead of overwriting. */
  async addOwned(entry: TrackedOwnedInput): Promise<AddOwnedOutcome> {
    const outcome = this.ctx.storage.transactionSync(() => this.addOwnedSync(entry));
    if (outcome.status === "deferred") await this.wakeForWork();
    return outcome;
  }

  /** Idempotent cancellation tombstone: prevents delayed addOwned from resurrecting a cancelled label. */
  async removeOwned(entry: Tracked): Promise<{ changed: boolean; state: TrackedState }> {
    const result = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const existing = this.sql.exec<TrackedRow>(
        "SELECT * FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?",
        entry.tracking, entry.site, entry.labelId,
      ).toArray()[0];
      if (!existing) {
        this.sql.exec(
          `INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, updated_at, state_reason)
           VALUES (?, ?, ?, 'cancelled', ?, 0, 0, ?, 'cancelled_tombstone')`,
          entry.tracking, entry.site, entry.labelId, now, now,
        );
        return { changed: true, state: "cancelled" as const };
      }
      if (TERMINAL_STATES.has(existing.state)) {
        return { changed: false, state: existing.state };
      }
      this.sql.exec(
        `UPDATE tracked
         SET state = 'cancelled', updated_at = ?, state_reason = 'removed_by_owner'
         WHERE tracking = ? AND site = ? AND label_id = ? AND state IN ('active', 'active-unverified', 'conflict')`,
        now, entry.tracking, entry.site, entry.labelId,
      );
      return { changed: true, state: "cancelled" as const };
    });
    if (result.changed && this.hasReadyDeferredReconcileSync()) {
      await this.wakeForWork();
    }
    return result;
  }

  private markDoneOwnedSync(entry: Tracked): boolean {
    const now = Date.now();
    const updated = this.sql.exec<{ tracking: string }>(
      `UPDATE tracked
       SET state = 'done', done = 1, updated_at = ?, state_reason = 'delivered'
       WHERE tracking = ? AND site = ? AND label_id = ? AND state = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM tracking_suspensions s
           WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
         )
       RETURNING tracking`,
      now, entry.tracking, entry.site, entry.labelId,
    ).toArray();
    return updated.length > 0;
  }

  /** Marks an active, unsuspended owned triple as delivered (`done`). Returns whether a row changed. */
  async markDoneOwned(entry: Tracked): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => this.markDoneOwnedSync(entry));
  }

  /** Advances `checked_at` on an active, unsuspended owned triple. Returns whether a row changed. */
  async touchOwned(entry: Tracked): Promise<boolean> {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const updated = this.sql.exec<{ tracking: string }>(
        `UPDATE tracked
         SET checked_at = ?, updated_at = ?
         WHERE tracking = ? AND site = ? AND label_id = ? AND state = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM tracking_suspensions s
             WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
           )
         RETURNING tracking`,
        now, now, entry.tracking, entry.site, entry.labelId,
      ).toArray();
      return updated.length > 0;
    });
  }

  private verifyDispatchSync(tracking: string, site: string, labelId: string, eventAtMs: number | null = null): DispatchVerification {
    if (this.isSuspendedSync(tracking)) {
      return { ok: false, disposition: "suspended", reason: "tracking_suspended" };
    }
    const nonTerminal = this.sql.exec<TrackedRow>(
      "SELECT * FROM tracked WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict')",
      tracking,
    ).toArray();
    if (nonTerminal.some(row => row.state === "conflict")) {
      return { ok: false, disposition: "suspended", reason: "conflict_state" };
    }
    if (nonTerminal.length > 1) {
      return { ok: false, disposition: "suspended", reason: "multiple_non_terminal" };
    }
    const row = this.sql.exec<TrackedRow>(
      "SELECT * FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?",
      tracking, site, labelId,
    ).toArray()[0];
    if (!row) {
      return { ok: false, disposition: "unknown", reason: "triple_not_found" };
    }
    if (row.state === "active-unverified") {
      return { ok: false, disposition: "unverified", reason: "active_unverified" };
    }
    if (row.state !== "active") {
      return { ok: false, disposition: "terminal", reason: `state_${row.state}` };
    }
    if (eventAtMs !== null && Number.isFinite(eventAtMs) && eventAtMs < row.created_at - SCAN_SKEW_MS) {
      return { ok: false, disposition: "stale_scan", reason: "scan_predates_label" };
    }
    return { ok: true, entry: { tracking: row.tracking, site: row.site, labelId: row.label_id, createdAt: row.created_at } };
  }

  /** Re-verifies that (tracking, site, labelId) is still active, unsuspended, and newer than scan skew. */
  async verifyDispatchOwned(tracking: string, site: string, labelId: string, eventAtMs: number | null = null): Promise<DispatchVerification> {
    return this.verifyDispatchSync(tracking, site, labelId, eventAtMs);
  }

  /** Returns the sole active, unsuspended owner for a tracking number, or null. */
  async findOwned(tracking: string): Promise<TrackedWithCreatedAt | null> {
    if (this.isSuspendedSync(tracking)) return null;
    const rows = this.sql.exec<TrackedRow>(
      "SELECT * FROM tracked WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict')",
      tracking,
    ).toArray();
    if (rows.length !== 1 || rows[0]!.state !== "active") return null;
    const row = rows[0]!;
    return { tracking: row.tracking, site: row.site, labelId: row.label_id, createdAt: row.created_at };
  }

  /** Live active, unsuspended labels to poll, least recently checked first. */
  async dueOwned(limit = CHECK_LIMIT, allowedSites?: readonly string[] | null): Promise<TrackedWithCreatedAt[]> {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const cutoff = now - TRACK_DAYS * 86_400_000;
      if (allowedSites == null) {
        this.sql.exec(
          `UPDATE tracked
           SET state = 'expired', done = 1, updated_at = ?, state_reason = 'expired_ttl'
           WHERE state = 'active' AND created_at < ?
             AND NOT EXISTS (
               SELECT 1 FROM tracking_suspensions s
               WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
             )`,
          now, cutoff,
        );
        return this.sql.exec<{ tracking: string; site: string; label_id: string; created_at: number }>(
          `SELECT tracking, site, label_id, created_at
           FROM tracked
           WHERE state = 'active'
             AND NOT EXISTS (
               SELECT 1 FROM tracking_suspensions s
               WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
             )
           ORDER BY checked_at, created_at LIMIT ?`,
          limit,
        ).toArray().map(row => ({ tracking: row.tracking, site: row.site, labelId: row.label_id, createdAt: row.created_at }));
      }
      if (allowedSites.length === 0 || limit <= 0) return [];
      const sitesJson = JSON.stringify(allowedSites);
      this.sql.exec(
        `UPDATE tracked
         SET state = 'expired', done = 1, updated_at = ?, state_reason = 'expired_ttl'
         WHERE state = 'active' AND created_at < ?
           AND site IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (
             SELECT 1 FROM tracking_suspensions s
             WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
           )`,
        now, cutoff, sitesJson,
      );
      return this.sql.exec<{ tracking: string; site: string; label_id: string; created_at: number }>(
        `SELECT tracking, site, label_id, created_at
         FROM tracked
         WHERE state = 'active'
           AND site IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (
             SELECT 1 FROM tracking_suspensions s
             WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
           )
         ORDER BY checked_at, created_at LIMIT ?`,
        sitesJson, limit,
      ).toArray().map(row => ({ tracking: row.tracking, site: row.site, labelId: row.label_id, createdAt: row.created_at }));
    });
  }

  private claimDueOwnedSync(
    limit: number,
    allowedSites: readonly string[] | null | undefined,
    continuationSweepAt: number | null,
  ): { entries: TrackedWithCreatedAt[]; hasMore: boolean; sweepAt: number } {
    const now = Date.now();
    const cutoff = now - TRACK_DAYS * 86_400_000;
    const sweepAt = continuationSweepAt ?? now;
    const isFiltered = allowedSites != null;
    if (isFiltered && (allowedSites.length === 0 || limit <= 0)) {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'cron_poll_state'");
      return { entries: [], hasMore: false, sweepAt };
    }
    const sitesJson = isFiltered ? JSON.stringify(allowedSites) : null;
    const siteFilter = isFiltered ? "AND site IN (SELECT value FROM json_each(?))" : "";
    const siteArgs = isFiltered ? [sitesJson!] : [];

    this.sql.exec(
      `UPDATE tracked
       SET state = 'expired', done = 1, updated_at = ?, state_reason = 'expired_ttl'
       WHERE state = 'active' AND created_at < ?
         ${siteFilter}
         AND NOT EXISTS (
           SELECT 1 FROM tracking_suspensions s
           WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
         )`,
      now, cutoff, ...siteArgs,
    );

    const sweepFilter = continuationSweepAt !== null ? "AND checked_at < ?" : "";
    const sweepArgs = continuationSweepAt !== null ? [continuationSweepAt] : [];
    const selected = this.sql.exec<{ tracking: string; site: string; label_id: string; created_at: number }>(
      `SELECT tracking, site, label_id, created_at
       FROM tracked
       WHERE state = 'active'
         ${siteFilter}
         ${sweepFilter}
         AND NOT EXISTS (
           SELECT 1 FROM tracking_suspensions s
           WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
         )
       ORDER BY checked_at, created_at LIMIT ?`,
      ...siteArgs, ...sweepArgs, limit,
    ).toArray();

    for (const row of selected) {
      this.sql.exec(
        `UPDATE tracked
         SET checked_at = ?, updated_at = ?
         WHERE tracking = ? AND site = ? AND label_id = ? AND state = 'active'`,
        now, now, row.tracking, row.site, row.label_id,
      );
    }

    const remaining = selected.length < limit
      ? 0
      : this.sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n
           FROM tracked
           WHERE state = 'active'
             ${siteFilter}
             AND checked_at < ?
             AND NOT EXISTS (
               SELECT 1 FROM tracking_suspensions s
               WHERE s.tracking = tracked.tracking AND s.cleared_at IS NULL
             )`,
          ...siteArgs, sweepAt,
        ).one().n;

    const hasMore = remaining > 0;
    if (hasMore) {
      const state: CronPollState = { sweepAt, allowedSites: allowedSites ? [...allowedSites] : null };
      this.sql.exec(
        "INSERT INTO tracking_meta (key, value) VALUES ('cron_poll_state', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        JSON.stringify(state),
      );
    } else {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'cron_poll_state'");
    }

    return {
      entries: selected.map(row => ({ tracking: row.tracking, site: row.site, labelId: row.label_id, createdAt: row.created_at })),
      hasMore,
      sweepAt,
    };
  }

  /**
   * Atomically expires >60d rows, claims up to `limit` active unsuspended rows by advancing
   * `checked_at` in one transaction (avoiding per-label touchOwned RPCs), and schedules alarm
   * continuation when more labels remain in the sweep.
   */
  async claimDueOwned(
    limit = CHECK_BATCH_LIMIT,
    allowedSites?: readonly string[] | null,
    continuationSweepAt: number | null = null,
  ): Promise<{ entries: TrackedWithCreatedAt[]; hasMore: boolean; sweepAt: number }> {
    const claimed = this.ctx.storage.transactionSync(() =>
      this.claimDueOwnedSync(limit, allowedSites, continuationSweepAt),
    );
    await this.wakeForWork();
    return claimed;
  }

  /** Imports non-activating terminal history records without overwriting existing rows or reactivating claims. */
  async recordTerminalHistoryOwned(
    entries: readonly { tracking: string; site: string; labelId: string; state: "done" | "expired" | "cancelled"; createdAt: number }[],
  ): Promise<number> {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      let inserted = 0;
      for (const entry of entries) {
        const doneVal = entry.state === "cancelled" ? 0 : 1;
        const existing = this.sql.exec<TrackedRow>(
          "SELECT * FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?",
          entry.tracking, entry.site, entry.labelId,
        ).toArray()[0];
        if (!existing) {
          this.sql.exec(
            `INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, updated_at, state_reason)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'terminal_history_import')`,
            entry.tracking, entry.site, entry.labelId, entry.state, entry.createdAt, doneVal, now,
          );
          inserted += 1;
        } else if (existing.state === "active-unverified" || existing.state === "legacy-done") {
          this.sql.exec(
            `UPDATE tracked
             SET state = ?, done = ?, updated_at = ?, state_reason = 'terminal_history_reconciled'
             WHERE tracking = ? AND site = ? AND label_id = ?`,
            entry.state, doneVal, now, entry.tracking, entry.site, entry.labelId,
          );
        }
      }
      return inserted;
    });
  }

  private reconcileStoreOwnedSync(
    site: string,
    claims: readonly TrackingReconciliationClaim[],
    phase: ReconcilePhase = "all",
  ): { promoted: number; conflicts: number; terminalRecorded: number; orphanedCancelled: number; deferred: number } {
    const now = Date.now();
    const cutoff = now - TRACK_DAYS * 86_400_000;
    let promoted = 0, conflicts = 0, terminalRecorded = 0, orphanedCancelled = 0, deferred = 0;

    const terminalClaims: { claim: TrackingReconciliationClaim; targetState: "done" | "expired" | "cancelled" }[] = [];
    const liveClaims: TrackingReconciliationClaim[] = [];
    const seenKeys = new Set<string>();

    for (const claim of claims) {
      seenKeys.add(JSON.stringify([claim.tracking, claim.labelId]));
      const isTerminalDelivered = claim.status === "bought" && claim.deliveryState === "delivered";
      const isTerminalExpired = claim.status === "bought" && !isTerminalDelivered && claim.createdAt < cutoff;
      const isTerminalCancelled = claim.status === "cancelled";
      if (isTerminalCancelled || isTerminalDelivered || isTerminalExpired) {
        terminalClaims.push({
          claim,
          targetState: isTerminalCancelled ? "cancelled" : isTerminalDelivered ? "done" : "expired",
        });
      } else {
        liveClaims.push(claim);
      }
    }

    if (phase === "all" || phase === "terminal_and_orphans") {
      for (const { claim, targetState } of terminalClaims) {
        const existing = this.sql.exec<TrackedRow>(
          "SELECT * FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?",
          claim.tracking, site, claim.labelId,
        ).toArray()[0];
        const doneVal = targetState === "cancelled" ? 0 : 1;
        if (!existing) {
          this.sql.exec(
            `INSERT INTO tracked (tracking, site, label_id, state, created_at, checked_at, done, updated_at, state_reason)
             VALUES (?, ?, ?, ?, ?, 0, ?, ?, 'reconciled_terminal')`,
            claim.tracking, site, claim.labelId, targetState, claim.createdAt, doneVal, now,
          );
          terminalRecorded += 1;
        } else if (existing.state === "active-unverified" || existing.state === "legacy-done" || existing.state === "active") {
          this.sql.exec(
            `UPDATE tracked
             SET state = ?, done = ?, updated_at = ?, state_reason = 'reconciled_terminal'
             WHERE tracking = ? AND site = ? AND label_id = ?`,
            targetState, doneVal, now, claim.tracking, site, claim.labelId,
          );
          terminalRecorded += 1;
        }
      }

      // Any provisional row belonging to `site` not found in the store's labels is orphaned -> cancelled.
      const siteUnverified = this.sql.exec<TrackedRow>(
        "SELECT * FROM tracked WHERE site = ? AND state = 'active-unverified'",
        site,
      ).toArray();
      for (const row of siteUnverified) {
        if (!seenKeys.has(JSON.stringify([row.tracking, row.label_id]))) {
          this.sql.exec(
            `UPDATE tracked
             SET state = 'cancelled', done = 0, updated_at = ?, state_reason = 'reconciled_orphan'
             WHERE tracking = ? AND site = ? AND label_id = ? AND state = 'active-unverified'`,
            now, row.tracking, site, row.label_id,
          );
          orphanedCancelled += 1;
        }
      }
    }

    if (phase === "all" || phase === "live") {
      this.clearDeferredReconcileSiteSync(site);

      // Promote claims matching this site's own `active-unverified` rows before other live claims
      // so same-site dual-live conflicts resolve to `conflict` within a single Pass 2 run.
      const ownUnverifiedKeys = new Set(
        this.sql.exec<{ tracking: string; label_id: string }>(
          "SELECT tracking, label_id FROM tracked WHERE site = ? AND state = 'active-unverified'",
          site,
        ).toArray().map(r => JSON.stringify([r.tracking, r.label_id])),
      );
      const orderedLive = [
        ...liveClaims.filter(c => ownUnverifiedKeys.has(JSON.stringify([c.tracking, c.labelId]))),
        ...liveClaims.filter(c => !ownUnverifiedKeys.has(JSON.stringify([c.tracking, c.labelId]))),
      ];

      for (const claim of orderedLive) {
        const existing = this.sql.exec<TrackedRow>(
          "SELECT * FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?",
          claim.tracking, site, claim.labelId,
        ).toArray()[0];
        if (!existing) {
          const res = this.addOwnedSync({ tracking: claim.tracking, site, labelId: claim.labelId, createdAt: claim.createdAt });
          if (res.status === "added") promoted += 1;
          else if (res.status === "deferred") deferred += 1;
          else if (res.status === "conflict") conflicts += 1;
        } else if (existing.state === "active-unverified" || existing.state === "legacy-done") {
          const suspended = this.isSuspendedSync(claim.tracking);
          if (!suspended) {
            this.sql.exec(
              `UPDATE tracked
               SET state = 'expired', done = 1, updated_at = ?, state_reason = 'expired_before_reuse'
               WHERE tracking = ? AND state IN ('active', 'active-unverified') AND created_at < ?
                 AND NOT (site = ? AND label_id = ?)`,
              now, claim.tracking, cutoff, site, claim.labelId,
            );
          }
          const others = this.sql.exec<TrackedRow>(
            `SELECT * FROM tracked
             WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict')
               AND NOT (site = ? AND label_id = ?)`,
            claim.tracking, site, claim.labelId,
          ).toArray();
          if (!suspended && others.length > 0 && others.every(o => o.state === "active-unverified")) {
            this.recordDeferredReconcileSync(site, claim.tracking);
            deferred += 1;
            continue;
          }
          if (suspended || others.length > 0) {
            // Quarantine competing claimants and pause webhook/poll tracking updates until resolved via resolveConflictOwned.
            this.sql.exec(
              `UPDATE tracked
               SET state = 'conflict', done = 0, updated_at = ?, state_reason = 'reconcile_conflict'
               WHERE tracking = ? AND (state IN ('active', 'active-unverified') OR (site = ? AND label_id = ?))`,
              now, claim.tracking, site, claim.labelId,
            );
            const first = others[0];
            this.recordConflictSync(
              claim.tracking,
              first?.site ?? "",
              first?.label_id ?? "",
              site,
              claim.labelId,
              suspended ? "tracking_suspended" : "reconcile_competing_claimants",
              [
                ...others.map(o => ({ site: o.site, labelId: o.label_id, state: "conflict" })),
                { site, labelId: claim.labelId, state: "conflict" },
              ],
              now,
            );
            conflicts += 1;
          } else {
            const reconciledCreatedAt = claim.createdAt > 0
              ? Math.min(existing.created_at, claim.createdAt)
              : existing.created_at;
            this.sql.exec(
              `UPDATE tracked
               SET state = 'active', done = 0, created_at = ?, updated_at = ?, state_reason = 'reconciled_active'
               WHERE tracking = ? AND site = ? AND label_id = ?`,
              reconciledCreatedAt, now, claim.tracking, site, claim.labelId,
            );
            promoted += 1;
          }
        }
      }
    }

    return { promoted, conflicts, terminalRecorded, orphanedCancelled, deferred };
  }

  /**
   * Reconciles migrated provisional rows (`active-unverified` and `legacy-done`) and missing
   * store labels against authoritative StoreShipping label records in two deterministic passes:
   * Pass 1 resolves all terminal claims + orphaned `active-unverified` cleanup before
   * Pass 2 promotes or registers live claims, preventing false reuse conflicts.
   */
  async reconcileStoreOwned(
    site: string,
    claims: readonly TrackingReconciliationClaim[],
    phase: ReconcilePhase = "all",
  ): Promise<{ promoted: number; conflicts: number; terminalRecorded: number; orphanedCancelled: number }> {
    const res = this.ctx.storage.transactionSync(() => this.reconcileStoreOwnedSync(site, claims, phase));
    if (res.deferred > 0 || this.hasReadyDeferredReconcileSync()) {
      await this.wakeForWork();
    }
    return {
      promoted: res.promoted,
      conflicts: res.conflicts,
      terminalRecorded: res.terminalRecorded,
      orphanedCancelled: res.orphanedCancelled,
    };
  }

  private readReconcileBackoffSync(): ReconcileBackoffMap {
    const raw = this.sql.exec<{ value: string }>(
      "SELECT value FROM tracking_meta WHERE key = 'reconcile_backoff'",
    ).toArray()[0]?.value;
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as ReconcileBackoffMap)
        : {};
    } catch {
      return {};
    }
  }

  private writeReconcileBackoffSync(backoff: ReconcileBackoffMap): void {
    const keys = Object.keys(backoff);
    if (keys.length === 0) {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'reconcile_backoff'");
    } else {
      this.sql.exec(
        "INSERT INTO tracking_meta (key, value) VALUES ('reconcile_backoff', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        JSON.stringify(backoff),
      );
    }
  }

  private readReconcileSweepSync(): ReconcileSweepState | null {
    const raw = this.sql.exec<{ value: string }>(
      "SELECT value FROM tracking_meta WHERE key = 'reconcile_unverified_state'",
    ).toArray()[0]?.value;
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as ReconcileSweepState;
      if (
        (parsed.phase === "terminal_and_orphans" || parsed.phase === "live")
        && Array.isArray(parsed.pendingSites)
        && Array.isArray(parsed.completedPass1)
      ) {
        return parsed;
      }
    } catch {
      // Corrupt state: clear and rebuild from tracked rows.
    }
    this.sql.exec("DELETE FROM tracking_meta WHERE key = 'reconcile_unverified_state'");
    return null;
  }

  private writeReconcileSweepSync(state: ReconcileSweepState | null): void {
    if (!state) {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'reconcile_unverified_state'");
    } else {
      this.sql.exec(
        "INSERT INTO tracking_meta (key, value) VALUES ('reconcile_unverified_state', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        JSON.stringify(state),
      );
    }
  }

  private unverifiedSitesSync(allowedSites: readonly string[] | null): string[] {
    if (allowedSites !== null && allowedSites.length === 0) return [];
    return allowedSites === null
      ? this.sql.exec<{ site: string }>(
          "SELECT DISTINCT site FROM tracked WHERE state = 'active-unverified' ORDER BY site",
        ).toArray().map(r => r.site)
      : this.sql.exec<{ site: string }>(
          `SELECT DISTINCT site FROM tracked
           WHERE state = 'active-unverified'
             AND site IN (SELECT value FROM json_each(?))
           ORDER BY site`,
          JSON.stringify(allowedSites),
        ).toArray().map(r => r.site);
  }

  private readReconcileDeferredSync(): ReconcileDeferredMap {
    const raw = this.sql.exec<{ value: string }>(
      "SELECT value FROM tracking_meta WHERE key = 'reconcile_deferred'",
    ).toArray()[0]?.value;
    const out = Object.create(null) as ReconcileDeferredMap;
    if (!raw) return out;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [site, list] of Object.entries(parsed as Record<string, unknown>)) {
          if (!site || !Array.isArray(list)) continue;
          const trackings = Array.from(new Set(list.filter((t): t is string => typeof t === "string" && t.length > 0)));
          if (trackings.length > 0) out[site] = trackings;
        }
      }
    } catch {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'reconcile_deferred'");
    }
    return out;
  }

  private writeReconcileDeferredSync(deferred: ReconcileDeferredMap): void {
    const keys = Object.keys(deferred);
    if (keys.length === 0) {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'reconcile_deferred'");
    } else {
      this.sql.exec(
        "INSERT INTO tracking_meta (key, value) VALUES ('reconcile_deferred', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        JSON.stringify(deferred),
      );
    }
  }

  private recordDeferredReconcileSync(site: string, tracking: string): void {
    const deferred = this.readReconcileDeferredSync();
    const list = deferred[site] ?? [];
    if (!list.includes(tracking)) {
      deferred[site] = [...list, tracking];
      this.writeReconcileDeferredSync(deferred);
    }
  }

  private clearDeferredReconcileSiteSync(site: string): void {
    const deferred = this.readReconcileDeferredSync();
    if (Object.hasOwn(deferred, site)) {
      delete deferred[site];
      this.writeReconcileDeferredSync(deferred);
    }
  }

  private deferredSitesSync(allowedSites: readonly string[] | null): string[] {
    if (allowedSites !== null && allowedSites.length === 0) return [];
    const deferred = this.readReconcileDeferredSync();
    return Object.keys(deferred)
      .filter(site => allowedSites === null || allowedSites.includes(site))
      .sort();
  }

  private readyDeferredSitesSync(allowedSites: readonly string[] | null): string[] {
    if (allowedSites !== null && allowedSites.length === 0) return [];
    const deferred = this.readReconcileDeferredSync();
    const ready: string[] = [];
    for (const [site, trackings] of Object.entries(deferred)) {
      if (allowedSites !== null && !allowedSites.includes(site)) continue;
      const unblocked = trackings.some(
        tracking => this.sql.exec<{ n: number }>(
          "SELECT 1 AS n FROM tracked WHERE tracking = ? AND state = 'active-unverified' LIMIT 1",
          tracking,
        ).toArray().length === 0,
      );
      if (unblocked) ready.push(site);
    }
    return ready.sort();
  }

  private hasReadyDeferredReconcileSync(): boolean {
    return this.readyDeferredSitesSync(safeAllowedStoreIds(this.env)).length > 0;
  }

  private nextUnverifiedReconcileAtSync(now: number): number | null {
    const allowed = safeAllowedStoreIds(this.env);
    const sites = Array.from(new Set([
      ...this.unverifiedSitesSync(allowed),
      ...this.readyDeferredSitesSync(allowed),
    ])).sort();
    if (sites.length === 0) return null;
    const backoff = this.readReconcileBackoffSync();
    let earliest: number | null = null;
    for (const site of sites) {
      try {
        assertSite(this.env, site);
      } catch {
        continue;
      }
      const entry = backoff[site];
      if (entry && entry.attempts >= MAX_RECONCILE_ATTEMPTS) continue;
      const dueAt = entry ? entry.nextAt : now;
      if (earliest === null || dueAt < earliest) earliest = dueAt;
    }
    return earliest;
  }

  /**
   * Automatically reconciles migrated `active-unverified` rows in bounded batches
   * (<= RECONCILE_BATCH_LIMIT subrequests per invocation) using two-pass reconciliation
   * (Pass 1 `terminal_and_orphans` across all sites before Pass 2 `live`).
   */
  async reconcileUnverifiedBatch(
    allowedSites?: readonly string[] | null,
    maxSubrequests = RECONCILE_BATCH_LIMIT,
    resetBackoff = false,
  ): Promise<ReconcileBatchSummary> {
    if (this.reconcileInFlight) return this.reconcileInFlight;
    const run = this.reconcileUnverifiedBatchOnce(allowedSites, maxSubrequests, resetBackoff).finally(() => {
      this.reconcileInFlight = null;
    });
    this.reconcileInFlight = run;
    return run;
  }

  private async reconcileUnverifiedBatchOnce(
    allowedSitesParam: readonly string[] | null | undefined,
    maxSubrequests: number,
    resetBackoff: boolean,
  ): Promise<ReconcileBatchSummary> {
    const summary: ReconcileBatchSummary = {
      sitesReconciled: 0,
      promoted: 0,
      conflicts: 0,
      terminalRecorded: 0,
      orphanedCancelled: 0,
      subrequestsUsed: 0,
      hasMore: false,
    };
    const batchLimit = Math.min(RECONCILE_BATCH_LIMIT, Math.max(0, maxSubrequests));
    if (batchLimit <= 0) return summary;

    const now = Date.now();
    const effectiveAllowed = allowedSitesParam !== undefined ? (allowedSitesParam ? [...allowedSitesParam] : null) : safeAllowedStoreIds(this.env);
    if (effectiveAllowed !== null && effectiveAllowed.length === 0) return summary;

    const backoff: ReconcileBackoffMap = resetBackoff ? {} : this.readReconcileBackoffSync();
    if (resetBackoff) this.writeReconcileBackoffSync(backoff);

    const isSiteAllowed = (site: string, filter: readonly string[] | null): boolean => {
      if (filter !== null && !filter.includes(site)) return false;
      try {
        assertSite(this.env, site);
        return true;
      } catch {
        return false;
      }
    };

    const recordFailure = (site: string) => {
      const prev = backoff[site]?.attempts ?? 0;
      const wait = RECONCILE_RETRY_MS[Math.min(prev, RECONCILE_RETRY_MS.length - 1)]!;
      backoff[site] = { attempts: prev + 1, nextAt: Date.now() + wait };
    };

    let sweep = this.readReconcileSweepSync();
    if (!sweep) {
      const allCandidateSites = Array.from(new Set([
        ...this.unverifiedSitesSync(effectiveAllowed),
        ...this.readyDeferredSitesSync(effectiveAllowed),
      ])).sort();
      const dueSites = allCandidateSites.filter(site => {
        if (!isSiteAllowed(site, effectiveAllowed)) return false;
        const b = backoff[site];
        if (b && (b.attempts >= MAX_RECONCILE_ATTEMPTS || b.nextAt > now)) return false;
        return true;
      });
      if (dueSites.length === 0) {
        // Prune stale backoff entries for sites that no longer have unverified or deferred work.
        const remainingSet = new Set([
          ...this.unverifiedSitesSync(null),
          ...this.deferredSitesSync(null),
        ]);
        for (const site of Object.keys(backoff)) {
          if (!remainingSet.has(site)) delete backoff[site];
        }
        this.writeReconcileBackoffSync(backoff);
        await this.wakeForWork();
        return summary;
      }

      // Single-batch fast path: all due sites fit in one bounded invocation -> run Pass 1 then Pass 2 directly.
      if (dueSites.length <= batchLimit) {
        const loaded = new Map<string, TrackingReconciliationClaim[]>();
        const failedThisCall = new Set<string>();
        for (const site of dueSites) {
          summary.subrequestsUsed += 1;
          try {
            const store: DurableObjectStub<StoreShipping> = this.env.SHIP_STORES.get(this.env.SHIP_STORES.idFromName(site));
            loaded.set(site, await store.trackingReconciliationClaims());
            delete backoff[site];
          } catch {
            failedThisCall.add(site);
            recordFailure(site);
          }
        }
        if (loaded.size > 0) {
          this.ctx.storage.transactionSync(() => {
            for (const [site, claims] of loaded) {
              const r1 = this.reconcileStoreOwnedSync(site, claims, "terminal_and_orphans");
              summary.terminalRecorded += r1.terminalRecorded;
              summary.orphanedCancelled += r1.orphanedCancelled;
            }
            for (const [site, claims] of loaded) {
              const r2 = this.reconcileStoreOwnedSync(site, claims, "live");
              summary.promoted += r2.promoted;
              summary.conflicts += r2.conflicts;
              summary.terminalRecorded += r2.terminalRecorded;
              summary.orphanedCancelled += r2.orphanedCancelled;
              summary.sitesReconciled += 1;
            }
          });
        }

        // Follow-up wave within the remaining subrequest budget for deferred sites that just
        // became unblocked after provisional rows were reconciled in Pass 1/Pass 2 above.
        const followUpSites = this.readyDeferredSitesSync(effectiveAllowed).filter(site => {
          if (failedThisCall.has(site) || !isSiteAllowed(site, effectiveAllowed)) return false;
          const b = backoff[site];
          if (b && (b.attempts >= MAX_RECONCILE_ATTEMPTS || b.nextAt > Date.now())) return false;
          return true;
        });
        if (followUpSites.length > 0) {
          const budgetLeft = Math.max(0, batchLimit - summary.subrequestsUsed);
          const wave = followUpSites.slice(0, budgetLeft);
          const followLoaded = new Map<string, TrackingReconciliationClaim[]>();
          for (const site of wave) {
            summary.subrequestsUsed += 1;
            try {
              const store: DurableObjectStub<StoreShipping> = this.env.SHIP_STORES.get(this.env.SHIP_STORES.idFromName(site));
              followLoaded.set(site, await store.trackingReconciliationClaims());
              delete backoff[site];
            } catch {
              recordFailure(site);
            }
          }
          if (followLoaded.size > 0) {
            this.ctx.storage.transactionSync(() => {
              for (const [site, claims] of followLoaded) {
                const r1 = this.reconcileStoreOwnedSync(site, claims, "terminal_and_orphans");
                summary.terminalRecorded += r1.terminalRecorded;
                summary.orphanedCancelled += r1.orphanedCancelled;
              }
              for (const [site, claims] of followLoaded) {
                const r2 = this.reconcileStoreOwnedSync(site, claims, "live");
                summary.promoted += r2.promoted;
                summary.conflicts += r2.conflicts;
                summary.terminalRecorded += r2.terminalRecorded;
                summary.orphanedCancelled += r2.orphanedCancelled;
                summary.sitesReconciled += 1;
              }
            });
          }
          if (followUpSites.length > wave.length) {
            summary.hasMore = true;
          }
        }

        const remainingSet = new Set([
          ...this.unverifiedSitesSync(null),
          ...this.deferredSitesSync(null),
        ]);
        for (const site of Object.keys(backoff)) {
          if (!remainingSet.has(site)) delete backoff[site];
        }
        this.writeReconcileBackoffSync(backoff);
        await this.wakeForWork();
        return summary;
      }

      // Multi-batch two-pass sweep: finish Pass 1 across all sites before starting Pass 2.
      sweep = {
        phase: "terminal_and_orphans",
        pendingSites: dueSites,
        completedPass1: [],
        allowedSites: effectiveAllowed,
      };
    }

    const batch = sweep.pendingSites.slice(0, batchLimit);
    const rest = sweep.pendingSites.slice(batchLimit);
    const filter = sweep.allowedSites;
    for (const site of batch) {
      if (!isSiteAllowed(site, filter)) continue;
      summary.subrequestsUsed += 1;
      try {
        const store: DurableObjectStub<StoreShipping> = this.env.SHIP_STORES.get(this.env.SHIP_STORES.idFromName(site));
        const claims = await store.trackingReconciliationClaims();
        delete backoff[site];
        const res = this.ctx.storage.transactionSync(() => this.reconcileStoreOwnedSync(site, claims, sweep!.phase));
        summary.promoted += res.promoted;
        summary.conflicts += res.conflicts;
        summary.terminalRecorded += res.terminalRecorded;
        summary.orphanedCancelled += res.orphanedCancelled;
        if (sweep.phase === "terminal_and_orphans") {
          sweep.completedPass1.push(site);
        } else {
          summary.sitesReconciled += 1;
        }
      } catch {
        recordFailure(site);
      }
    }

    if (rest.length > 0) {
      sweep.pendingSites = rest;
      this.writeReconcileSweepSync(sweep);
      summary.hasMore = true;
    } else if (sweep.phase === "terminal_and_orphans" && sweep.completedPass1.length > 0) {
      this.writeReconcileSweepSync({
        phase: "live",
        pendingSites: sweep.completedPass1,
        completedPass1: [],
        allowedSites: sweep.allowedSites,
      });
      summary.hasMore = true;
    } else {
      this.writeReconcileSweepSync(null);
      summary.hasMore = this.readyDeferredSitesSync(effectiveAllowed).some(site => {
        if (!isSiteAllowed(site, effectiveAllowed)) return false;
        const b = backoff[site];
        return !(b && (b.attempts >= MAX_RECONCILE_ATTEMPTS || b.nextAt > Date.now()));
      });
    }

    const remainingSet = new Set([
      ...this.unverifiedSitesSync(null),
      ...this.deferredSitesSync(null),
    ]);
    for (const site of Object.keys(backoff)) {
      if (!remainingSet.has(site)) delete backoff[site];
    }
    this.writeReconcileBackoffSync(backoff);
    await this.wakeForWork();
    return summary;
  }

  /** Audited operator reconciliation to clear a conflict suspension when competing claims are resolved. */
  async resolveConflictOwned(params: {
    tracking: string;
    promote?: { site: string; labelId: string } | null;
    operator: string;
    reason: string;
  }): Promise<{ cleared: boolean; promoted: boolean; error?: string }> {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const susp = this.sql.exec<{ tracking: string }>(
        "SELECT tracking FROM tracking_suspensions WHERE tracking = ? AND cleared_at IS NULL",
        params.tracking,
      ).toArray()[0];
      if (!susp) return { cleared: false, promoted: false, error: "not_suspended" };

      if (params.promote) {
        const others = this.sql.exec<TrackedRow>(
          `SELECT * FROM tracked
           WHERE tracking = ? AND state IN ('active', 'active-unverified', 'conflict')
             AND NOT (site = ? AND label_id = ?)`,
          params.tracking, params.promote.site, params.promote.labelId,
        ).toArray();
        if (others.length > 0) {
          return { cleared: false, promoted: false, error: "competing_non_terminal_claims_exist" };
        }
        const target = this.sql.exec<TrackedRow>(
          "SELECT * FROM tracked WHERE tracking = ? AND site = ? AND label_id = ?",
          params.tracking, params.promote.site, params.promote.labelId,
        ).toArray()[0];
        if (!target || TERMINAL_STATES.has(target.state)) {
          return { cleared: false, promoted: false, error: "promoted_claim_unavailable" };
        }
        this.sql.exec(
          `UPDATE tracked
           SET state = 'active', done = 0, updated_at = ?, state_reason = 'operator_promoted'
           WHERE tracking = ? AND site = ? AND label_id = ?`,
          now, params.tracking, params.promote.site, params.promote.labelId,
        );
      }

      this.sql.exec(
        "UPDATE tracking_suspensions SET cleared_at = ?, cleared_by = ? WHERE tracking = ?",
        now, params.operator, params.tracking,
      );
      this.sql.exec(
        `INSERT INTO tracking_conflicts (conflict_id, tracking, existing_site, existing_label_id, incoming_site, incoming_label_id, detected_at, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        `res_${crypto.randomUUID()}`,
        params.tracking,
        params.promote?.site ?? "",
        params.promote?.labelId ?? "",
        params.operator,
        "",
        now,
        `resolved:${params.reason}`,
      );
      return { cleared: true, promoted: Boolean(params.promote) };
    });
  }

  /**
   * Admits a webhook batch into the durable inbox and compact receipt log in ONE atomic
   * SQLite transaction before any StoreShipping RPC is made. Unconditionally wakes the
   * inbox alarm afterward so retries after a crash before `setAlarm` still recover.
   */
  async admitWebhookBatch(
    items: readonly WebhookBatchItemInput[],
    allowedSites: readonly string[] | null,
  ): Promise<WebhookResponseItem[]> {
    const responses = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const out: WebhookResponseItem[] = [];
      for (const item of items) {
        if (!item.valid) {
          out.push({ statusCode: 400, errors: [{ message: "unreadable tracking event" }] });
          continue;
        }
        // 1. Exact replay receipt check (never rebind already-admitted events).
        const exact = this.sql.exec<{ http_status: number; message: string | null }>(
          `SELECT http_status, message FROM webhook_receipts
           WHERE tracking = ? AND status = ? AND event_time = ? AND payload_digest = ?`,
          item.tracking, item.status, item.eventTime, item.payloadDigest,
        ).toArray()[0];
        if (exact) {
          out.push({ statusCode: exact.http_status, errors: exact.message ? [{ message: exact.message }] : [] });
          continue;
        }
        // 2. Divergent payload on the same (tracking, status, event_time) key -> hold as ambiguous.
        const divergent = this.sql.exec<{ payload_digest: string }>(
          `SELECT payload_digest FROM webhook_receipts
           WHERE tracking = ? AND status = ? AND event_time = ? AND payload_digest != ?
           LIMIT 1`,
          item.tracking, item.status, item.eventTime, item.payloadDigest,
        ).toArray()[0];
        if (divergent) {
          const msg = "ambiguous divergent webhook payload";
          this.sql.exec(
            `INSERT INTO webhook_receipts (tracking, status, event_time, payload_digest, disposition, site, label_id, http_status, message, admitted_at)
             VALUES (?, ?, ?, ?, 'held-ambiguous', NULL, NULL, 409, ?, ?)`,
            item.tracking, item.status, item.eventTime, item.payloadDigest, msg, now,
          );
          out.push({ statusCode: 409, errors: [{ message: msg }] });
          continue;
        }

        // 3. Attribution against Option B tracking ownership.
        const suspended = this.isSuspendedSync(item.tracking);
        const rows = this.sql.exec<TrackedRow>(
          "SELECT * FROM tracked WHERE tracking = ?",
          item.tracking,
        ).toArray();
        const active = rows.filter(r => r.state === "active");
        const unverified = rows.filter(r => r.state === "active-unverified");
        const conflicts = rows.filter(r => r.state === "conflict");

        if (suspended || conflicts.length > 0 || active.length + unverified.length > 1) {
          const msg = "tracking number quarantined due to conflict";
          this.sql.exec(
            `INSERT INTO webhook_receipts (tracking, status, event_time, payload_digest, disposition, site, label_id, http_status, message, admitted_at)
             VALUES (?, ?, ?, ?, 'suspended', NULL, NULL, 409, ?, ?)`,
            item.tracking, item.status, item.eventTime, item.payloadDigest, msg, now,
          );
          out.push({ statusCode: 409, errors: [{ message: msg }] });
          continue;
        }

        if (unverified.length === 1) {
          const msg = "tracking binding awaiting verification";
          this.sql.exec(
            `INSERT INTO webhook_receipts (tracking, status, event_time, payload_digest, disposition, site, label_id, http_status, message, admitted_at)
             VALUES (?, ?, ?, ?, 'held-ambiguous', ?, ?, 409, ?, ?)`,
            item.tracking, item.status, item.eventTime, item.payloadDigest, unverified[0]!.site, unverified[0]!.label_id, msg, now,
          );
          out.push({ statusCode: 409, errors: [{ message: msg }] });
          continue;
        }

        if (active.length === 0) {
          const hasTerminal = rows.some(r => TERMINAL_STATES.has(r.state));
          const disposition = hasTerminal ? "terminal" : "unknown";
          const msg = hasTerminal ? "not a live label" : "not a label Ship sold";
          this.sql.exec(
            `INSERT INTO webhook_receipts (tracking, status, event_time, payload_digest, disposition, site, label_id, http_status, message, admitted_at)
             VALUES (?, ?, ?, ?, ?, NULL, NULL, 404, ?, ?)`,
            item.tracking, item.status, item.eventTime, item.payloadDigest, disposition, msg, now,
          );
          out.push({ statusCode: 404, errors: [{ message: msg }] });
          continue;
        }

        const owner = active[0]!;
        if (allowedSites !== null && !allowedSites.includes(owner.site)) {
          // Do not wake StoreShipping or persist a blocking receipt across allowlist env checks.
          out.push({ statusCode: 403, errors: [{ message: `This Ship service does not serve store ${owner.site}. Whoever runs it can add that id to SHIP_STORE_IDS.` }] });
          continue;
        }

        if (item.eventAtMs !== null && Number.isFinite(item.eventAtMs) && item.eventAtMs < owner.created_at - SCAN_SKEW_MS) {
          const msg = "stale scan predates label creation";
          this.sql.exec(
            `INSERT INTO webhook_receipts (tracking, status, event_time, payload_digest, disposition, site, label_id, http_status, message, admitted_at)
             VALUES (?, ?, ?, ?, 'terminal', ?, ?, 422, ?, ?)`,
            item.tracking, item.status, item.eventTime, item.payloadDigest, owner.site, owner.label_id, msg, now,
          );
          out.push({ statusCode: 422, errors: [{ message: msg }] });
          continue;
        }

        if (item.delivery === null) {
          this.sql.exec(
            `INSERT INTO webhook_receipts (tracking, status, event_time, payload_digest, disposition, site, label_id, http_status, message, admitted_at)
             VALUES (?, ?, ?, ?, 'routed-noop', ?, ?, 200, NULL, ?)`,
            item.tracking, item.status, item.eventTime, item.payloadDigest, owner.site, owner.label_id, now,
          );
          out.push({ statusCode: 200, errors: [] });
          continue;
        }

        this.sql.exec(
          `INSERT INTO webhook_receipts (tracking, status, event_time, payload_digest, disposition, site, label_id, http_status, message, admitted_at)
           VALUES (?, ?, ?, ?, 'routed', ?, ?, 200, NULL, ?)`,
          item.tracking, item.status, item.eventTime, item.payloadDigest, owner.site, owner.label_id, now,
        );
        this.sql.exec(
          `INSERT INTO webhook_inbox (inbox_id, tracking, status, event_time, payload_digest, site, label_id, delivery_json, event_at_ms, state, attempts, next_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
          `inb_${crypto.randomUUID()}`,
          item.tracking,
          item.status,
          item.eventTime,
          item.payloadDigest,
          owner.site,
          owner.label_id,
          JSON.stringify(item.delivery),
          item.eventAtMs,
          now,
          now,
        );
        out.push({ statusCode: 200, errors: [] });
      }
      return out;
    });

    await this.wakeForInbox();
    return responses;
  }

  private async wakeForInbox(): Promise<void> {
    await this.wakeForWork();
  }

  private async wakeForWork(): Promise<void> {
    const nextInbox = this.sql.exec<{ next_at: number | null }>(
      "SELECT MIN(next_at) AS next_at FROM webhook_inbox WHERE state = 'pending'",
    ).one().next_at;
    const hasCronPoll = this.sql.exec<{ n: number }>(
      "SELECT 1 AS n FROM tracking_meta WHERE key = 'cron_poll_state' LIMIT 1",
    ).toArray().length > 0;
    const hasReconcileSweep = this.sql.exec<{ n: number }>(
      "SELECT 1 AS n FROM tracking_meta WHERE key = 'reconcile_unverified_state' LIMIT 1",
    ).toArray().length > 0;
    const now = Date.now();
    const candidates: number[] = [];
    if (nextInbox !== null) candidates.push(Math.max(nextInbox, now + 1000));
    if (hasCronPoll) candidates.push(now + 1000);
    if (hasReconcileSweep) {
      candidates.push(now + 1000);
    } else {
      const nextReconcile = this.nextUnverifiedReconcileAtSync(now);
      if (nextReconcile !== null) candidates.push(Math.max(nextReconcile, now + 1000));
    }
    if (candidates.length === 0) return;
    const target = Math.min(...candidates);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > target) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  /**
   * Drains due webhook inbox rows under a single-flight guard, synchronously re-verifying
   * ownership, suspension, and scan timestamps immediately before every dispatch/retry.
   */
  async drainInbox(limit = INBOX_BATCH_LIMIT): Promise<{ delivered: number; held: number; closed: number; failed: number }> {
    if (this.inboxDrainInFlight) return this.inboxDrainInFlight;
    const run = this.drainInboxOnce(limit).finally(() => {
      this.inboxDrainInFlight = null;
    });
    this.inboxDrainInFlight = run;
    return run;
  }

  private async drainInboxOnce(limit: number): Promise<{ delivered: number; held: number; closed: number; failed: number }> {
    const now = Date.now();
    const due = this.sql.exec<{
      inbox_id: string;
      tracking: string;
      site: string;
      label_id: string;
      delivery_json: string;
      event_at_ms: number | null;
      attempts: number;
    }>(
      `SELECT inbox_id, tracking, site, label_id, delivery_json, event_at_ms, attempts
       FROM webhook_inbox
       WHERE state = 'pending' AND next_at <= ?
       ORDER BY next_at, created_at LIMIT ?`,
      now, limit,
    ).toArray();

    const summary = { delivered: 0, held: 0, closed: 0, failed: 0 };
    for (const item of due) {
      const verified = this.verifyDispatchSync(item.tracking, item.site, item.label_id, item.event_at_ms);
      if (!verified.ok) {
        const nextState = verified.disposition === "suspended" || verified.disposition === "unverified" ? "held" : "closed";
        this.sql.exec(
          "UPDATE webhook_inbox SET state = ?, last_error = ? WHERE inbox_id = ?",
          nextState, verified.reason, item.inbox_id,
        );
        if (nextState === "held") summary.held += 1;
        else summary.closed += 1;
        continue;
      }
      try {
        assertSite(this.env, item.site);
      } catch {
        this.sql.exec(
          "UPDATE webhook_inbox SET state = 'held', last_error = 'store_not_served' WHERE inbox_id = ?",
          item.inbox_id,
        );
        summary.held += 1;
        continue;
      }
      const delivery = JSON.parse(item.delivery_json) as Delivery;
      try {
        const store: DurableObjectStub<StoreShipping> = this.env.SHIP_STORES.get(this.env.SHIP_STORES.idFromName(item.site));
        const stored = await store.recordDelivery(item.label_id, delivery, item.tracking);
        if (stored === null) {
          this.sql.exec(
            "UPDATE webhook_inbox SET state = 'closed', last_error = 'store_rejected' WHERE inbox_id = ?",
            item.inbox_id,
          );
          summary.closed += 1;
          continue;
        }
        this.ctx.storage.transactionSync(() => {
          if (stored === "delivered") {
            this.markDoneOwnedSync({ tracking: item.tracking, site: item.site, labelId: item.label_id });
          }
          this.sql.exec("DELETE FROM webhook_inbox WHERE inbox_id = ?", item.inbox_id);
        });
        summary.delivered += 1;
      } catch (error) {
        summary.failed += 1;
        const nextAttempts = item.attempts + 1;
        const message = error instanceof Error ? error.message.slice(0, 200) : "unknown";
        if (nextAttempts >= MAX_INBOX_ATTEMPTS) {
          this.sql.exec(
            "UPDATE webhook_inbox SET state = 'dead_letter', attempts = ?, last_error = ? WHERE inbox_id = ?",
            nextAttempts, message, item.inbox_id,
          );
        } else {
          const wait = INBOX_RETRY_MS[Math.min(item.attempts, INBOX_RETRY_MS.length - 1)]!;
          this.sql.exec(
            "UPDATE webhook_inbox SET attempts = ?, next_at = ?, last_error = ? WHERE inbox_id = ?",
            nextAttempts, Date.now() + wait, message, item.inbox_id,
          );
        }
      }
    }
    await this.wakeForWork();
    return summary;
  }

  private async drainCronPollContinuation(maxSubrequests: number): Promise<void> {
    const raw = this.sql.exec<{ value: string }>(
      "SELECT value FROM tracking_meta WHERE key = 'cron_poll_state'",
    ).toArray()[0]?.value;
    if (!raw) return;
    const config = pitneyConfig(this.env);
    if (!config) {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'cron_poll_state'");
      return;
    }
    let state: CronPollState;
    try {
      state = JSON.parse(raw) as CronPollState;
    } catch {
      this.sql.exec("DELETE FROM tracking_meta WHERE key = 'cron_poll_state'");
      return;
    }
    const batchLimit = Math.min(CHECK_BATCH_LIMIT, Math.max(1, Math.floor(maxSubrequests / 2)));
    const claimed = this.ctx.storage.transactionSync(() =>
      this.claimDueOwnedSync(batchLimit, state.allowedSites, state.sweepAt),
    );
    for (const entry of claimed.entries) {
      try {
        assertSite(this.env, entry.site);
      } catch {
        continue;
      }
      let delivery: Delivery | null;
      try {
        delivery = await trackParcel(config, entry.tracking);
      } catch {
        continue;
      }
      if (!delivery) continue;
      const eventAtMs = Date.parse(delivery.at);
      const verified = this.verifyDispatchSync(
        entry.tracking,
        entry.site,
        entry.labelId,
        Number.isFinite(eventAtMs) ? eventAtMs : null,
      );
      if (!verified.ok) continue;
      try {
        const store: DurableObjectStub<StoreShipping> = this.env.SHIP_STORES.get(this.env.SHIP_STORES.idFromName(entry.site));
        const stored = await store.recordDelivery(entry.labelId, delivery, entry.tracking);
        if (stored === "delivered") {
          this.ctx.storage.transactionSync(() =>
            this.markDoneOwnedSync({ tracking: entry.tracking, site: entry.site, labelId: entry.labelId }),
          );
        }
      } catch {
        // Store unavailable for this label; its turn comes round again.
      }
    }
  }

  override async alarm(): Promise<void> {
    const inboxResult = await this.drainInbox(INBOX_BATCH_LIMIT);
    const inboxSubrequests = inboxResult.delivered + inboxResult.failed + inboxResult.closed;
    let remainingSubrequestBudget = Math.max(0, 45 - inboxSubrequests);
    if (remainingSubrequestBudget >= 2) {
      const reconcileResult = await this.reconcileUnverifiedBatch(undefined, remainingSubrequestBudget);
      remainingSubrequestBudget = Math.max(0, remainingSubrequestBudget - reconcileResult.subrequestsUsed);
    }
    if (remainingSubrequestBudget >= 4) {
      await this.drainCronPollContinuation(remainingSubrequestBudget);
    }
    await this.wakeForWork();
  }

  /** Operational metrics for inbox backlog, retry age, conflicts, ambiguity holds, and dead letters. */
  async metrics(): Promise<TrackingMetrics> {
    const now = Date.now();
    const inboxPending = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_inbox WHERE state = 'pending'").one().n;
    const inboxHeld = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_inbox WHERE state = 'held'").one().n;
    const inboxDeadLetter = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM webhook_inbox WHERE state = 'dead_letter'").one().n;
    const oldestPending = this.sql.exec<{ oldest: number | null }>("SELECT MIN(created_at) AS oldest FROM webhook_inbox WHERE state = 'pending'").one().oldest;
    const activeSuspensions = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracking_suspensions WHERE cleared_at IS NULL").one().n;
    const conflictRecords = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracking_conflicts").one().n;
    const trackedActive = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracked WHERE state = 'active'").one().n;
    const trackedUnverified = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tracked WHERE state = 'active-unverified'").one().n;
    return {
      inboxPending,
      inboxHeld,
      inboxDeadLetter,
      oldestInboxAgeMs: oldestPending === null ? null : Math.max(0, now - oldestPending),
      activeSuspensions,
      conflictRecords,
      trackedActive,
      trackedUnverified,
    };
  }

  // --- Safe transition legacy shims (never destructively mutate another owner) ---

  /** @deprecated Legacy shim delegating non-destructively to `addOwned`. */
  async add(entry: Tracked): Promise<void> {
    await this.addOwned(entry);
  }
  /** @deprecated Legacy unowned remove refuses to mutate shared tracking keys without ownership. */
  async remove(_tracking: string): Promise<void> {
    console.warn("ship tracking legacy remove called without ownership");
    throw new Error("legacy remove is disabled; use removeOwned");
  }
  /** @deprecated Legacy unowned markDone is a safe no-op with telemetry. */
  async markDone(_tracking: string): Promise<void> {
    console.warn("ship tracking legacy markDone ignored without ownership");
  }
  /** @deprecated Legacy unowned touch is a safe no-op with telemetry. */
  async touch(_tracking: string): Promise<void> {
    console.warn("ship tracking legacy touch ignored without ownership");
  }
  async find(tracking: string): Promise<Tracked | null> {
    const found = await this.findOwned(tracking);
    return found ? { tracking: found.tracking, site: found.site, labelId: found.labelId } : null;
  }
  async due(limit = CHECK_LIMIT, allowedSites?: readonly string[] | null): Promise<Tracked[]> {
    const entries = await this.dueOwned(limit, allowedSites);
    return entries.map(({ tracking, site, labelId }) => ({ tracking, site, labelId }));
  }
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

/** PB's Basic credentials against Ship's, compared without leaking how far they matched. */
async function credentialsMatch(request: Request, env: Env): Promise<boolean> {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Basic ") || header.length > 1024) return false;
  let given: string;
  try {
    given = atob(header.slice(6).trim());
  } catch {
    return false;
  }
  const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([digest(given), digest(`${env.PB_TRACKING_USER}:${env.PB_TRACKING_PASSWORD}`)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        Object.defineProperty(out, key, {
          value: canonicalValue(entry),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return out;
  }
  return value;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value);
}

/** One of PB's trackingEvents, or unreadable sentinel. */
async function prepareWebhookItem(event: unknown): Promise<WebhookBatchItemInput> {
  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    return { valid: false, tracking: "", status: "", eventTime: "", payloadDigest: "", delivery: null, eventAtMs: null };
  }
  const record = event as Record<string, unknown>;
  const { trackingNumber, packageStatus, eventDescription, eventDate, eventTime, eventTimeOffset } = record;
  if (typeof trackingNumber !== "string" || !TRACKING_NUMBER.test(trackingNumber)) {
    return { valid: false, tracking: "", status: "", eventTime: "", payloadDigest: "", delivery: null, eventAtMs: null };
  }
  const hasValidDate = isValidIsoDate(eventDate);
  const at = hasValidDate ? scanTime(eventDate, eventTime, eventTimeOffset) : new Date().toISOString();
  const parsedAtMs = hasValidDate ? Date.parse(at) : NaN;
  const eventTimeKey = hasValidDate && Number.isFinite(parsedAtMs) ? at : "none";
  const statusKey = typeof packageStatus === "string" ? packageStatus : "";
  const payloadDigest = await sha256Hex(JSON.stringify(canonicalValue(record)));
  return {
    valid: true,
    tracking: trackingNumber,
    status: statusKey,
    eventTime: eventTimeKey,
    payloadDigest,
    delivery: deliveryFromScan(packageStatus, eventDescription, at),
    eventAtMs: hasValidDate && Number.isFinite(parsedAtMs) ? parsedAtMs : null,
  };
}

/**
 * POST /v1/tracking/pitney: Pitney Bowes's tracking updates for every label bought
 * under DinkusKit's developer account. Persists valid events into TrackingIndex's
 * durable inbox and compact receipt log in one atomic transaction before answering
 * 200; returns 5xx only when admission itself fails to commit so PB retries.
 */
export async function handleTrackingWebhook(request: Request, env: Env): Promise<Response> {
  const reference = request.headers.get("x-pb-referenceid");
  const echo: Record<string, string> = reference && /^[A-Za-z0-9._:-]{1,200}$/.test(reference) ? { "x-pb-referenceid": reference } : {};
  if (request.method !== "POST") return json({ error: { code: "METHOD_NOT_ALLOWED", message: "method not allowed" } }, 405, { allow: "POST", ...echo });
  if (!env.PB_TRACKING_USER || !env.PB_TRACKING_PASSWORD) return json({ error: { code: "NOT_CONFIGURED", message: "tracking updates are not set up" } }, 503, echo);
  if (!await credentialsMatch(request, env)) return json({ error: { code: "UNAUTHORIZED", message: "unauthorized" } }, 401, { "www-authenticate": 'Basic realm="DinkusKit Ship"', ...echo });
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return json({ error: { code: "TOO_LARGE", message: "too large" } }, 413, echo);
  let body: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ error: { code: "TOO_LARGE", message: "too large" } }, 413, echo);
    body = JSON.parse(text);
  } catch {
    return json({ error: { code: "BAD_REQUEST", message: "the body is not JSON" } }, 400, echo);
  }
  const events = typeof body === "object" && body !== null ? (body as { trackingEvents?: unknown }).trackingEvents : undefined;
  if (!Array.isArray(events) || events.length > MAX_EVENTS) return json({ error: { code: "BAD_REQUEST", message: "trackingEvents must be a list" } }, 400, echo);
  if (events.length === 0) return json({ responses: [] }, 200, echo);

  let allowedSites: string[] | null;
  try {
    allowedSites = allowedStoreIds(env);
  } catch {
    allowedSites = [];
  }

  try {
    const prepared = await Promise.all(events.map(prepareWebhookItem));
    const responses = await trackingIndex(env).admitWebhookBatch(prepared, allowedSites);
    return json({ responses }, 200, echo);
  } catch (error) {
    if (error instanceof ServiceError) {
      return json({ error: { code: error.code, message: error.message } }, error.status, echo);
    }
    return json({ error: { code: "ADMISSION_FAILED", message: "could not persist tracking events" } }, 500, echo);
  }
}

/**
 * Reconciles a set of authoritative store IDs into TrackingIndex in two global passes
 * (all terminal + orphan cleanups across all stores before any live promotions) while
 * gating per store so one unreachable store never stalls the rest.
 */
export async function reconcileStores(
  env: Env,
  sites: readonly string[],
): Promise<Record<string, { ok: true; promoted: number; conflicts: number; terminalRecorded: number; orphanedCancelled: number } | { ok: false; error: string }>> {
  const index = trackingIndex(env);
  const loaded = new Map<string, TrackingReconciliationClaim[]>();
  const summary: Record<string, { ok: true; promoted: number; conflicts: number; terminalRecorded: number; orphanedCancelled: number } | { ok: false; error: string }> = {};

  for (const site of sites) {
    try {
      assertSite(env, site);
      const store: DurableObjectStub<StoreShipping> = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(site));
      loaded.set(site, await store.trackingReconciliationClaims());
    } catch (error) {
      summary[site] = { ok: false, error: error instanceof Error ? error.message : "unknown" };
    }
  }

  // Pass 1: terminal claims and orphaned active-unverified cleanups across all reachable stores.
  const pass1 = new Map<string, { terminalRecorded: number; orphanedCancelled: number }>();
  for (const [site, claims] of loaded) {
    try {
      const r1 = await index.reconcileStoreOwned(site, claims, "terminal_and_orphans");
      pass1.set(site, { terminalRecorded: r1.terminalRecorded, orphanedCancelled: r1.orphanedCancelled });
    } catch (error) {
      summary[site] = { ok: false, error: error instanceof Error ? error.message : "unknown" };
    }
  }

  // Pass 2: live promotions only after all stores' terminal/orphan history is settled.
  for (const [site, claims] of loaded) {
    if (summary[site]) continue;
    try {
      const r2 = await index.reconcileStoreOwned(site, claims, "live");
      const r1 = pass1.get(site)!;
      summary[site] = {
        ok: true,
        promoted: r2.promoted,
        conflicts: r2.conflicts,
        terminalRecorded: r1.terminalRecorded + r2.terminalRecorded,
        orphanedCancelled: r1.orphanedCancelled + r2.orphanedCancelled,
      };
    } catch (error) {
      summary[site] = { ok: false, error: error instanceof Error ? error.message : "unknown" };
    }
  }

  return summary;
}

/**
 * The daily check: claims a bounded batch (<= CHECK_BATCH_LIMIT) via claimDueOwned
 * so per-invocation subrequests stay strictly under 50, schedules alarm continuation
 * for remaining labels, and re-verifies ownership, suspension, and scan timestamps
 * immediately before calling StoreShipping.recordDelivery.
 */
export async function checkDeliveries(env: Env): Promise<{ asked: number; moved: number; failed: number }> {
  const result = { asked: 0, moved: 0, failed: 0 };
  let allowedSites: string[] | null;
  try {
    allowedSites = allowedStoreIds(env);
  } catch {
    return result;
  }
  if (allowedSites !== null && allowedSites.length === 0) return result;
  const index = trackingIndex(env);
  await index.reconcileUnverifiedBatch(allowedSites, RECONCILE_BATCH_LIMIT, true);
  const config = pitneyConfig(env);
  if (!config) return result;
  const claimed = await index.claimDueOwned(CHECK_BATCH_LIMIT, allowedSites);
  for (const entry of claimed.entries) {
    try {
      assertSite(env, entry.site);
    } catch {
      continue;
    }

    let delivery: Delivery | null;
    try {
      delivery = await trackParcel(config, entry.tracking);
    } catch {
      result.failed += 1;
      continue;
    }
    result.asked += 1;
    if (!delivery) continue;

    const eventAtMs = Date.parse(delivery.at);
    const verified = await index.verifyDispatchOwned(
      entry.tracking,
      entry.site,
      entry.labelId,
      Number.isFinite(eventAtMs) ? eventAtMs : null,
    );
    if (!verified.ok) continue;

    try {
      const store: DurableObjectStub<StoreShipping> = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(entry.site));
      const stored = await store.recordDelivery(entry.labelId, delivery, entry.tracking);
      if (stored === "delivered") {
        await index.markDoneOwned({ tracking: entry.tracking, site: entry.site, labelId: entry.labelId });
      }
      if (stored !== null) result.moved += 1;
    } catch {
      result.failed += 1;
    }
  }
  if (result.failed) console.error("ship tracking check", JSON.stringify(result));
  return result;
}
