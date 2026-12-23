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
export interface CodexAccountDays {
  key: string; name: string; days: ReadonlyMap<string, number> | null;
  /** A private digest, equal for homes signed in to one login; null when the login could not be named. */
  login: string | null;
  /** When this login replaced another one in the home; null when none was seen before it. */
  since: number | null;
  /** When the read of `days` began. */
  readAt: number;
}
/** `stamp` changes with every settled read, so a cached report is not served past it. */
export interface CodexUsageReading extends CodexAccountDays { stamp: number }
/** Local Codex tokens per account key and UTC date. */
export type LocalCodexDays = ReadonlyMap<string, ReadonlyMap<string, number>>;
export interface CodexOutsideDay { date: string; tokens: number; final: boolean }
/** Several keys and names when several homes are signed in to one account. */
export interface CodexOutsideAccount {
  keys: string[]; names: string[];
  /** Null when no day of the window has an account total to compare. */
  days: CodexOutsideDay[] | null;
  /** Days of the window without such a total. A day the provider reports as zero is not one of them. */
  missing: number;
  /** Tokens counted here for another account may belong to this login, so the figures may be too high. */
  ambiguous: boolean;
}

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

const add = (into: Map<string, number>, date: string, tokens: number) => into.set(date, (into.get(date) ?? 0) + tokens);

export function codexOutsideAccounts(readings: readonly CodexAccountDays[], local: LocalCodexDays,
  window: { from: string; to: string }): CodexOutsideAccount[] {
  const inWindow = (date: string) => date >= window.from && date <= window.to;
  /* A home's tokens up to the day its login changed were spent on an earlier one. */
  const current = (reading: CodexAccountDays, date: string) => reading.since === null || date > utcDate(reading.since);
  const listed = new Map(readings.map(reading => [reading.key, reading]));
  /* Tokens of an account that is no longer listed, was never named, or had
     another login then may have been spent on any listed one, so they come off
     each difference. */
  const unnamed = new Map<string, number>();
  for (const [key, days] of local) {
    const reading = listed.get(key);
    for (const [date, tokens] of days) if (!reading || !current(reading, date)) add(unnamed, date, tokens);
  }
  /* Only a named login joins two homes. Equal totals prove nothing: two
     accounts can share them, and one login used today has no older ones. */
  const groups = new Map<string, CodexAccountDays[]>();
  for (const reading of readings) {
    const id = reading.login === null ? `key:${reading.key}` : `login:${reading.login}`;
    groups.set(id, [...groups.get(id) ?? [], reading]);
  }
  const spentHere = (reading: CodexAccountDays) => [...local.get(reading.key) ?? []].some(([date, tokens]) => tokens > 0 && inWindow(date) && current(reading, date));
  const dates = Math.round((dayStart(window.to) - dayStart(window.from)) / DAY) + 1;
  return [...groups.values()].map(members => {
    const totals = new Map<string, { tokens: number; final: boolean }>();
    for (const reading of members) for (const [date, tokens] of reading.days ?? []) {
      if (!inWindow(date) || !current(reading, date)) continue;
      const held = totals.get(date);
      // A day read before it ended stays provisional until it is read again.
      totals.set(date, { tokens: Math.max(held?.tokens ?? 0, tokens), final: held?.final === true || date < utcDate(reading.readAt) });
    }
    const days = [...totals].sort(([a], [b]) => a.localeCompare(b)).flatMap(([date, { tokens: total, final }]) => {
      const counted = members.reduce((sum, reading) => sum + (current(reading, date) ? local.get(reading.key)?.get(date) ?? 0 : 0), unnamed.get(date) ?? 0);
      const tokens = outsideTokens(total, counted);
      return tokens === null ? [] : [{ date, tokens, final }];
    });
    return {
      keys: members.map(reading => reading.key), names: members.map(reading => reading.name),
      days: totals.size ? days : null, missing: dates - totals.size,
      ambiguous: totals.size > 0 && readings.some(other => !members.includes(other) && (other.login === null || members[0]!.login === null) && spentHere(other)),
    };
  });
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
