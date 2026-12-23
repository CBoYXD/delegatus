import { listCodexAccounts, type CodexAccount } from "@/lib/accounts/codex";
import { CodexAppServerClient } from "@/lib/accounts/codexAppServer";

import type { CodexUsageReading } from "./codexOutside";
import { accountKey } from "./tokenUsage";

/*
 * Each Codex account's daily total, read for the Activity page through the
 * app-server connection the account limits use. The only request is
 * `account/usage/read`, which starts no model turn. The page's own refresh
 * drives it: nothing runs while nobody is looking, the answer never waits for a
 * read, and readings live in memory, one per listed account. Nothing about an
 * account is written or logged.
 */

export const CODEX_USAGE_TTL_MS = 10 * 60_000;
export const CODEX_USAGE_RETRY_MS = 5 * 60_000;
const DEADLINE_MS = 20_000;

export interface CodexUsageDependencies {
  accounts(): ReadonlyArray<Pick<CodexAccount, "id" | "label" | "home" | "createdAt" | "authPresent">>;
  start(home: string): Promise<Pick<CodexAppServerClient, "readDailyUsage" | "close">>;
  now(): number;
  deadlineMs: number;
}

const production: CodexUsageDependencies = {
  // A harness or a rehearsal that switched provider probes off gets no read either.
  accounts: () => process.env.LLV_ACCOUNT_QUOTA_DISABLED === "1" ? [] : listCodexAccounts(),
  start: home => CodexAppServerClient.start({ home, protocolProfile: "quota" }),
  now: Date.now,
  deadlineMs: DEADLINE_MS,
};

interface Entry {
  identity: string;
  days: Map<string, number> | null;
  /** When the last read settled; null before the first one. */
  at: number | null;
  stamp: number;
  inflight: Promise<void> | null;
}

export function createCodexAccountUsage(overrides: Partial<CodexUsageDependencies> = {}) {
  const deps = { ...production, ...overrides };
  const entries = new Map<string, Entry>();
  let stamps = 0;

  /** One account's days, or null when they could not be had before the deadline. */
  async function read(home: string): Promise<Map<string, number> | null> {
    let expired = false;
    let client: Awaited<ReturnType<CodexUsageDependencies["start"]>> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      const started = await deps.start(home);
      if (expired) { started.close(); return null; }
      client = started;
      try { return await started.readDailyUsage(); }
      finally { started.close(); }
    })().catch(() => null);
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => { expired = true; client?.close(); resolve(null); }, deps.deadlineMs);
    });
    try { return await Promise.race([work, deadline]); }
    finally { clearTimeout(timer); }
  }

  function refresh(entry: Entry, home: string): void {
    entry.inflight = read(home).then(days => {
      // Said once per turn to failure; the cause can carry a path or an address, so none is printed.
      if (!days && (entry.days || entry.at === null)) console.warn("[activity] a Codex account's daily usage could not be read");
      entry.days = days;
      entry.at = deps.now();
      entry.stamp = ++stamps;
      entry.inflight = null;
    });
  }

  return {
    /** What is held for every listed account now; stale ones are read again behind the answer. */
    readings(): CodexUsageReading[] {
      let accounts: ReturnType<CodexUsageDependencies["accounts"]>;
      try { accounts = deps.accounts(); }
      catch { return []; }
      const listed = new Set<string>();
      const readings = accounts.map(account => {
        const key = accountKey("codex", account.id), name = `Codex · ${account.label}`;
        if (!account.authPresent) return { key, name, days: null, stamp: 0 };
        listed.add(key);
        const identity = JSON.stringify([account.home, account.createdAt]);
        let entry = entries.get(key);
        if (entry?.identity !== identity) entries.set(key, entry = { identity, days: null, at: null, stamp: 0, inflight: null });
        const age = entry.at === null ? Infinity : deps.now() - entry.at;
        if (!entry.inflight && age >= (entry.days ? CODEX_USAGE_TTL_MS : CODEX_USAGE_RETRY_MS)) refresh(entry, account.home);
        return { key, name, days: entry.days, stamp: entry.stamp };
      });
      for (const key of entries.keys()) if (!listed.has(key)) entries.delete(key);
      return readings;
    },
    /** Resolves once every read under way has settled. */
    async settled(): Promise<void> {
      await Promise.all([...entries.values()].map(entry => entry.inflight));
    },
  };
}

const shared = globalThis as typeof globalThis & { __delegatusCodexAccountUsage?: ReturnType<typeof createCodexAccountUsage> };
/** The process's one holder of readings; the tokens route is its only caller. */
export const codexAccountUsage = () => (shared.__delegatusCodexAccountUsage ??= createCodexAccountUsage()).readings();
