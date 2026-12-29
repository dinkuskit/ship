export const SANDBOX_BRIDGE_LIMIT = 30;

/**
 * Wraps a mock PluginContext to enforce EmDash's per-invocation 30-call sandbox bridge cap
 * (kv, settings, storage, http, email, cron, log, users, media).
 */
export function meterBridge(ctx, { limit = SANDBOX_BRIDGE_LIMIT, label = "sandbox invocation" } = {}) {
  let calls = 0;
  let overflowError = null;
  const names = [];
  const take = (kind, key) => {
    calls += 1;
    const callName = `${kind}.${String(key)}`;
    names.push(callName);
    if (calls > limit) {
      const error = new Error(`${label}: sandbox bridge call ${calls} exceeded ${limit} (${callName})`);
      if (!overflowError) overflowError = error;
      throw error;
    }
  };
  const wrap = (target, kind) => {
    if (!target || typeof target !== "object") return target;
    return new Proxy(target, {
      get(object, key) {
        const value = object[key];
        if (typeof value !== "function") return value;
        return (...args) => {
          take(kind, key);
          return value.apply(object, args);
        };
      },
    });
  };
  const storage = ctx.storage && typeof ctx.storage === "object"
    ? new Proxy(ctx.storage, {
        get(object, name) {
          const table = object[name];
          return table && typeof table === "object" ? wrap(table, `storage.${String(name)}`) : table;
        },
      })
    : ctx.storage;
  const metered = {
    ...ctx,
    ...(ctx.kv ? { kv: wrap(ctx.kv, "kv") } : {}),
    ...(ctx.settings ? { settings: wrap(ctx.settings, "settings") } : {}),
    ...(ctx.storage ? { storage } : {}),
    ...(ctx.http ? { http: wrap(ctx.http, "http") } : {}),
    ...(ctx.email ? { email: wrap(ctx.email, "email") } : {}),
    ...(ctx.cron ? { cron: wrap(ctx.cron, "cron") } : {}),
    ...(ctx.log ? { log: wrap(ctx.log, "log") } : {}),
    ...(ctx.users ? { users: wrap(ctx.users, "users") } : {}),
    ...(ctx.media ? { media: wrap(ctx.media, "media") } : {}),
  };
  const assertWithinBudget = () => {
    if (overflowError) throw overflowError;
    if (calls > limit) {
      throw new Error(`${label}: sandbox bridge calls ${calls} exceeded ${limit}`);
    }
  };
  return {
    ctx: metered,
    get calls() { return calls; },
    get exceeded() { return overflowError !== null || calls > limit; },
    get overflowError() { return overflowError; },
    names,
    assertWithinBudget,
  };
}

export async function withBridgeBudget(ctx, options, fn) {
  const meter = meterBridge(ctx, options);
  try {
    return await fn(meter.ctx, meter);
  } finally {
    meter.assertWithinBudget();
  }
}
