import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import saved from "../../tests/handoff/v0.4.0-store.json";
import { initializeStoreSchema } from "../src/store";

let prevStoreIds: string | undefined;
beforeEach(() => {
  prevStoreIds = (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = "*";
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevStoreIds === undefined) delete (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS;
  else (env as unknown as { SHIP_STORE_IDS?: string }).SHIP_STORE_IDS = prevStoreIds;
});

// A store Ship 0.4.0 saved (tests/handoff/v0.4.0-store.json), with purchases it left
// unconfirmed, opened by this version: nothing saved changes, and the purchases are
// looked up while Pitney Bowes can still answer.

const PB = "https://shipping-api-sandbox.pitneybowes.com";
const HOUR = 3_600_000;
const NEW_COLUMNS = { retry_unverified: "NULL", lookup_attempts: "0", next_lookup_at: "NULL" };
const NEW_LABEL_COLUMNS = { transaction_id: "NULL", tracking_rev: "0", purchased_at: "NULL" };
type Row = Record<string, string>;

afterEach(() => vi.restoreAllMocks());

function dump(sql: SqlStorage): Record<string, Row[]> {
  return Object.fromEntries(Object.keys(saved.rows).map(table => {
    const columns = sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map(row => row.name);
    return [table, sql.exec<Row>(`SELECT ${columns.map(column => `quote(${column}) AS ${column}`).join(", ")} FROM ${table}`).toArray()];
  }));
}

test("a v0.4.0 store with unconfirmed purchases upgrades in place, and only the recent one is looked up", async () => {
  const store = env.SHIP_STORES.get(env.SHIP_STORES.idFromName(`site-${crypto.randomUUID()}`));
  const asked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(new Request(input, init).url);
    if (url.origin !== PB) throw new Error(`unexpected fetch ${url.origin}`);
    if (url.pathname === "/oauth/token") return Response.json({ access_token: "synthetic-pb-pass", expiresIn: 36000 });
    if ((init?.method ?? "GET") !== "GET") throw new Error("the upgrade bought or cancelled a label");
    asked.push(url.searchParams.get("originalTransactionId")!);
    return Response.json({ shipmentId: "RECOVERED", parcelTrackingNumber: "RECOVERED-TRACKING", rates: [{ totalCarrierCharge: 9.35 }], documents: [] });
  });
  const recent = `shp${"r".repeat(22)}`, old = `shp${"o".repeat(22)}`;

  await runInDurableObject(store, async (_, { storage }) => {
    const { sql } = storage;
    for (const { name } of sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'").toArray()) sql.exec(`DROP TABLE ${name}`);
    const isTable = (statement: string) => /^CREATE TABLE /i.test(statement);
    for (const statement of saved.schema.filter(isTable)) sql.exec(statement);
    for (const [table, rows] of Object.entries(saved.rows as Record<string, Row[]>)) {
      for (const row of rows) sql.exec(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).join(", ")})`);
    }
    for (const statement of saved.schema.filter(statement => !isTable(statement))) sql.exec(statement);
    // What 0.4.0 writes for a TEST order's sandbox purchase whose answer it lost.
    for (const [id, orderId, age] of [[recent, "order:1", 2 * HOUR], [old, "order:5", 30 * HOUR]] as const) {
      sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at, shipper_id, carrier_origin)
        SELECT ?, order_id, version, 1, 'PM', '{"boxId":"box"}', 28, 'unknown', 'user-1', ?, NULL, NULL FROM orders WHERE order_id = ?`, id, Date.now() - age, orderId);
    }
    const before = dump(sql);
    expect(before.purchases).toHaveLength(2);
    // Each start of the store runs this, so it has to be safe to repeat.
    for (let start = 0; start < 2; start++) {
      initializeStoreSchema(sql);
      expect(dump(sql)).toEqual({
        ...before,
        labels: before.labels!.map(row => ({ ...row, ...NEW_LABEL_COLUMNS })),
        purchases: before.purchases!.map(row => ({ ...row, ...NEW_COLUMNS })),
      });
      expect(sql.exec("SELECT * FROM replaced_purchases").toArray()).toEqual([]);
    }
    // 0.4.0 lists its columns when it writes a purchase, so going back to it still works on this storage.
    storage.transactionSync(() => {
      sql.exec(`INSERT INTO purchases (transaction_id, order_id, version, test, service, box, weight_oz, state, created_by, created_at, shipper_id, carrier_origin)
        VALUES ('rollback', 'order:2', 1, 1, 'PM', '{}', 1, 'pending', 'user-1', 1, NULL, NULL)`);
      sql.exec("DELETE FROM purchases WHERE transaction_id = 'rollback'");
    });
    await storage.deleteAlarm();
  });

  // Commerce's next call sets the alarm; no purchase of its own does.
  expect(await store.listLabels()).toMatchObject({ ok: true });
  expect(await runInDurableObject(store, async (_, { storage }) => storage.getAlarm())).toBeLessThan(Date.now() + 5000);
  await runDurableObjectAlarm(store);
  expect(asked).toEqual([recent]);
  await runInDurableObject(store, async (_, { storage: { sql } }) => {
    expect(sql.exec("SELECT order_id, tracking, status FROM labels WHERE shipment_id = 'RECOVERED'").toArray()).toEqual([{ order_id: "order:1", tracking: "RECOVERED-TRACKING", status: "bought" }]);
    expect(sql.exec("SELECT transaction_id FROM purchases").toArray()).toEqual([{ transaction_id: old }]);
  });
});
