import type { Database } from "bun:sqlite";

import { DAY, HOUR, USAGE_RETENTION_DAYS } from "./tokenStore";

/*
 * Codex work outside this machine, per account and UTC day: the account's own
 * daily total (`account/usage/read`) minus what this host counted for that
 * account (docs/design/activity-token-usage.md §4 rule 12). It is an estimate
 * for a whole account: no thread, task or project is named by either figure.
 */

/**
 * How far above the local count an account's total must be, as a share of that
 * count. On real accounts the two meters disagreed by 1–8% on days without
 * cloud work, and once by 24% the other way for no known cause; a day of cloud
 * builds ran 61% above. A quarter clears both kinds of disagreement and stays
 * far under that day.
 */
export const OUTSIDE_MIN_SHARE = 0.25;
/** A smaller difference is not reported whatever the local count: one turn of an agent already reads tens of thousands of tokens. */
export const OUTSIDE_MIN_TOKENS = 100_000;

/** `days` is the account's total per UTC date; null when it was not read. */
export interface CodexAccountDays { key: string; name: string; days: ReadonlyMap<string, number> | null }
/** `stamp` changes with every settled read, so a cached report is not served past it. */
export interface CodexUsageReading extends CodexAccountDays { stamp: number }
/** Local Codex tokens per account key and UTC date. */
export type LocalCodexDays = ReadonlyMap<string, ReadonlyMap<string, number>>;
export interface CodexOutsideDay { date: string; tokens: number; final: boolean }
/** Several keys and names when several homes are signed in to one account. */
export interface CodexOutsideAccount { keys: string[]; names: string[]; days: CodexOutsideDay[] | null }

/** The tokens to report for one account and day; null when they are not told apart from disagreement. Never negative. */
export function outsideTokens(account: number, local: number): number | null {
  const outside = account - local;
  return outside >= OUTSIDE_MIN_TOKENS && outside > local * OUTSIDE_MIN_SHARE ? outside : null;
}

export const utcDate = (at: number) => new Date(at).toISOString().slice(0, 10);
const dayStart = (date: string) => Date.parse(`${date}T00:00:00Z`);

/**
 * The part of a requested range this host can compare: UTC days after the one
 * counting began on (that one is partial), still inside the hourly rows, and
 * read to their end. The current day is included once everything before it was
 * read. Null when no day qualifies.
 */
export function codexOutsideWindow({ from, to, now, countedFrom, readUntil }: {
  from: string; to: string; now: number; countedFrom: number | null; readUntil: number | null;
}): { from: string; to: string } | null {
  if (countedFrom === null || readUntil === null) return null;
  const today = Math.floor(now / DAY), read = Math.floor(readUntil / DAY);
  const first = utcDate((Math.max(Math.floor(countedFrom / DAY), Math.floor(now / DAY - USAGE_RETENTION_DAYS)) + 1) * DAY);
  const last = utcDate((read >= today ? today : read - 1) * DAY);
  const window = { from: from > first ? from : first, to: to < last ? to : last };
  return window.from <= window.to ? window : null;
}

/** The provider answers every home signed in to one account with the same days. The two newest
    may still be moving between two reads, so they are left out of the comparison. */
function sharedDays(days: ReadonlyMap<string, number>, today: string): string | null {
  const yesterday = utcDate(dayStart(today) - DAY);
  const settled = [...days].filter(([date]) => date < yesterday).sort(([a], [b]) => a.localeCompare(b));
  return settled.some(([, tokens]) => tokens > 0) ? JSON.stringify(settled) : null;
}

const add = (into: Map<string, number>, date: string, tokens: number) => into.set(date, (into.get(date) ?? 0) + tokens);

export function codexOutsideAccounts(readings: readonly CodexAccountDays[], local: LocalCodexDays,
  window: { from: string; to: string }, today: string): CodexOutsideAccount[] {
  const listed = new Set(readings.map(reading => reading.key));
  /* Tokens of an account that is no longer listed, or was never named, may
     have been spent on any listed one, so they come off each difference. */
  const unnamed = new Map<string, number>();
  for (const [key, days] of local) if (!listed.has(key)) for (const [date, tokens] of days) add(unnamed, date, tokens);
  const groups = new Map<string, { keys: string[]; names: string[]; days: Map<string, number> | null }>();
  for (const reading of readings) {
    const id = (reading.days && sharedDays(reading.days, today)) ?? `key:${reading.key}`;
    const group = groups.get(id) ?? { keys: [], names: [], days: reading.days ? new Map<string, number>() : null };
    groups.set(id, group);
    group.keys.push(reading.key);
    group.names.push(reading.name);
    for (const [date, tokens] of reading.days ?? []) group.days!.set(date, Math.max(group.days!.get(date) ?? 0, tokens));
  }
  return [...groups.values()].map(({ keys, names, days }) => ({
    keys, names,
    days: days && [...days].filter(([date]) => date >= window.from && date <= window.to).sort(([a], [b]) => a.localeCompare(b)).flatMap(([date, total]) => {
      const counted = keys.reduce((sum, key) => sum + (local.get(key)?.get(date) ?? 0), unnamed.get(date) ?? 0);
      const tokens = outsideTokens(total, counted);
      return tokens === null ? [] : [{ date, tokens, final: date < today }];
    }),
  }));
}

/** This host's Codex tokens of the window, on the same basis as the provider's total: input with its cached part, and output. */
export function localCodexDays(db: Database, window: { from: string; to: string }): LocalCodexDays {
  const rows = db.query<{ day: number; account: string; tokens: number }, [number, number]>(`SELECT hour / 24 AS day, account,
      SUM(input + cache_read + cache_write + output) AS tokens
    FROM usage_hours WHERE host = '' AND hour >= ? AND hour < ? AND engine = 'codex' GROUP BY day, account`)
    .all(dayStart(window.from) / HOUR, (dayStart(window.to) + DAY) / HOUR);
  const local = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const days = local.get(row.account) ?? new Map<string, number>();
    local.set(row.account, days.set(utcDate(row.day * DAY), row.tokens));
  }
  return local;
}
