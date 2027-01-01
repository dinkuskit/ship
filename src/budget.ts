import type { PluginContext } from "emdash/plugin";

/** EmDash ends a sandboxed request at its 31st settings, storage, KV, network or log call. */
const CALL_LIMIT = 30;
/** It ends it after 30 seconds as well: nothing new begins after the first time, and no answer is waited for past the second. */
const BEGIN_MS = 12_000;
const DEADLINE_MS = 24_000;
const ANSWER_MS = 15_000;

/** The request has no calls or no time left, and the refused call was never made. */
export class BudgetError extends Error {
  constructor() {
    super("budget_spent");
    this.name = "BudgetError";
  }
}

export interface Budget {
  /** The plugin's context, with every call counted. */
  ctx: PluginContext;
  /** Whether work of up to this many calls may still begin. */
  room(calls: number): boolean;
}

/** Counts every call one request makes out of the sandbox, and refuses the one that would be too many. */
export function budgeted(host: PluginContext, clock: () => number = Date.now): Budget {
  const startedAt = clock();
  let used = 0;
  const spend = () => {
    if (used >= CALL_LIMIT) throw new BudgetError();
    used += 1;
  };
  const counted = <T extends object>(target: T, optional = false): T => new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key);
      return typeof value !== "function" ? value : async (...args: unknown[]) => {
        // A log line nobody waits for is left out rather than refused.
        if (optional && used >= CALL_LIMIT) return;
        spend();
        return value.apply(object, args) as unknown;
      };
    },
  });
  const ctx: PluginContext = {
    ...host,
    settings: counted(host.settings),
    kv: counted(host.kv),
    log: counted(host.log, true),
    storage: new Proxy(host.storage, { get: (object, name) => counted(Reflect.get(object, name) as object) }),
    http: {
      fetch: async (url, init) => {
        const left = Math.min(ANSWER_MS, startedAt + DEADLINE_MS - clock());
        if (!host.http || left <= 0) throw new BudgetError();
        spend();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // The bridge drops an AbortSignal, so a slow answer is given up on here. It counts as one that was lost.
          return await Promise.race([host.http.fetch(url, init), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("no answer in time")), left);
          })]);
        } finally {
          clearTimeout(timer);
        }
      },
    },
  };
  return { ctx, room: calls => used + calls <= CALL_LIMIT && clock() - startedAt < BEGIN_MS };
}
