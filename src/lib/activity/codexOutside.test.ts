import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { codexOutsideAccounts, codexOutsideWindow, outsideTokens, type CodexAccountDays, type CodexUsageReading, type LocalCodexDays } from "./codexOutside";
import { ActivityStore, LOCAL_HOST_KEY } from "./store";
import { activityTokensResponse } from "./tokenReport";
import { commitUsage } from "./tokenStore";

/* The calculation behind the Codex figure on Activity: an account's daily total
   minus what this host counted for it. All figures are invented; the shares are
   the ones measured on real accounts (1–8% above the local count on days
   without cloud work, one day 24% below, a day of cloud builds 61% above). */

const TODAY = "2026-12-23";
const WINDOW = { from: "2026-12-17", to: TODAY };
const days = (entries: Record<string, number>) => new Map(Object.entries(entries));
const reading = (key: string, entries: Record<string, number> | null, name = key): CodexAccountDays =>
  ({ key, name, days: entries === null ? null : days(entries) });
const local = (entries: Record<string, Record<string, number>>): LocalCodexDays =>
  new Map(Object.entries(entries).map(([key, value]) => [key, days(value)]));
const figures = (account: { days: Array<{ date: string; tokens: number }> | null } | undefined) =>
  account?.days?.map(day => [day.date, day.tokens]);

test("a difference below the threshold is not reported as cloud work", () => {
  // 5% above the local count, and a megatoken of it: ordinary disagreement.
  expect(outsideTokens(21_000_000, 20_000_000)).toBeNull();
  // Far above the local count in share, but under the floor in tokens.
  expect(outsideTokens(99_999, 0)).toBeNull();
  expect(outsideTokens(150_000, 60_000)).toBeNull();
});

test("a difference inside the threshold, up to its very edge, is not reported", () => {
  expect(outsideTokens(12_400_000, 10_000_000)).toBeNull();
  expect(outsideTokens(12_500_000, 10_000_000)).toBeNull();
});

test("a difference above the threshold is reported whole", () => {
  expect(outsideTokens(12_500_001, 10_000_000)).toBe(2_500_001);
  expect(outsideTokens(16_100_000, 10_000_000)).toBe(6_100_000);
  expect(outsideTokens(100_000, 0)).toBe(100_000);
});

test("a day whose account total is below the local count yields no figure and never a negative one", () => {
  expect(outsideTokens(7_600_000, 10_000_000)).toBeNull();
  expect(outsideTokens(0, 10_000_000)).toBeNull();
  const [account] = codexOutsideAccounts([reading("codex:a", { "2026-12-20": 7_600_000 })],
    local({ "codex:a": { "2026-12-20": 10_000_000, "2026-12-21": 5_000_000 } }), WINDOW, TODAY);
  expect(account!.days).toEqual([]);
});

test("the current day is marked as not final, and earlier days as final", () => {
  const [account] = codexOutsideAccounts([reading("codex:a", { "2026-12-22": 3_000_000, [TODAY]: 2_000_000 })],
    local({}), WINDOW, TODAY);
  expect(account!.days).toEqual([{ date: "2026-12-22", tokens: 3_000_000, final: true }, { date: TODAY, tokens: 2_000_000, final: false }]);
});

test("a day with no local row counts the whole total; a day outside the checked window is left alone", () => {
  const [account] = codexOutsideAccounts([reading("codex:a", { "2026-12-10": 9_000_000, "2026-12-19": 4_000_000, "2026-12-20": 1_050_000 })],
    local({ "codex:a": { "2026-12-20": 1_000_000 } }), WINDOW, TODAY);
  expect(figures(account)).toEqual([["2026-12-19", 4_000_000]]);
});

test("an unreadable account beside a readable one hides nothing and takes nothing from it", () => {
  const got = codexOutsideAccounts([reading("codex:a", null, "Codex · A"), reading("codex:b", { "2026-12-20": 3_000_000 }, "Codex · B")],
    local({ "codex:a": { "2026-12-20": 8_000_000 } }), WINDOW, TODAY);
  expect(got).toEqual([
    { keys: ["codex:a"], names: ["Codex · A"], days: null },
    { keys: ["codex:b"], names: ["Codex · B"], days: [{ date: "2026-12-20", tokens: 3_000_000, final: true }] },
  ]);
});

test("each account is compared with its own local tokens", () => {
  const got = codexOutsideAccounts([reading("codex:a", { "2026-12-20": 10_200_000 }), reading("codex:b", { "2026-12-20": 6_000_000 })],
    local({ "codex:a": { "2026-12-20": 10_000_000 }, "codex:b": { "2026-12-20": 1_000_000 } }), WINDOW, TODAY);
  expect(got.map(figures)).toEqual([[], [["2026-12-20", 5_000_000]]]);
});

test("local tokens no listed account can be named for may belong to any, so they come off each difference", () => {
  const got = codexOutsideAccounts([reading("codex:a", { "2026-12-20": 5_000_000 }), reading("codex:b", { "2026-12-20": 9_000_000 })],
    local({ unknown: { "2026-12-20": 3_000_000 }, "codex:removed": { "2026-12-20": 2_000_000 } }), WINDOW, TODAY);
  expect(got.map(figures)).toEqual([[], [["2026-12-20", 4_000_000]]]);
});

test("two homes signed in to one account are one account, counted against the tokens of both", () => {
  // The provider answers both with the same account-wide days; the two newest may have moved between the two reads.
  const shared = { "2026-12-19": 2_000_000, "2026-12-20": 9_000_000 };
  const got = codexOutsideAccounts([
    reading("codex:default", { ...shared, "2026-12-22": 50, [TODAY]: 100 }, "Codex · Main"),
    reading("codex:work", { ...shared, "2026-12-22": 90, [TODAY]: 200 }, "Codex · Work"),
  ], local({ "codex:default": { "2026-12-19": 2_000_000, "2026-12-20": 4_000_000 }, "codex:work": { "2026-12-20": 1_000_000 } }), WINDOW, TODAY);
  expect(got).toHaveLength(1);
  expect(got[0]!.keys).toEqual(["codex:default", "codex:work"]);
  expect(got[0]!.names).toEqual(["Codex · Main", "Codex · Work"]);
  expect(figures(got[0])).toEqual([["2026-12-20", 4_000_000]]);
});

test("two accounts that merely have no usage are not taken for one", () => {
  const got = codexOutsideAccounts([reading("codex:a", {}), reading("codex:b", {}), reading("codex:c", { "2026-12-20": 0 }),
    reading("codex:d", { "2026-12-20": 0 })], local({}), WINDOW, TODAY);
  expect(got).toHaveLength(4);
});

/* The checked window: UTC dates this host has both counted and read in full. */
const NOW = Date.parse("2026-12-23T15:00:00Z");
const window = (over: Partial<Parameters<typeof codexOutsideWindow>[0]> = {}) => codexOutsideWindow({ from: "2026-12-17", to: "2026-12-23",
  now: NOW, countedFrom: Date.parse("2026-10-01T10:00:00Z"), readUntil: NOW - 60_000, ...over });

test("the whole requested range is checked when counting and reading cover it", () => {
  expect(window()).toEqual({ from: "2026-12-17", to: "2026-12-23" });
  expect(window({ to: "2026-12-30" })).toEqual({ from: "2026-12-17", to: "2026-12-23" });
});

test("a day this host did not count in full is not checked: before counting began, or beyond the hourly rows", () => {
  // The first counted day is partial, so checking starts on the next one.
  expect(window({ countedFrom: Date.parse("2026-12-19T10:00:00Z") })).toEqual({ from: "2026-12-20", to: "2026-12-23" });
  expect(window({ countedFrom: null })).toBeNull();
  expect(window({ countedFrom: NOW })).toBeNull();
  expect(window({ from: "2026-01-01", countedFrom: Date.parse("2026-01-01T00:00:00Z") })!.from).toBe("2026-09-23");
});

test("a day this host has not read to the end is not checked", () => {
  expect(window({ readUntil: Date.parse("2026-12-21T06:00:00Z") })).toEqual({ from: "2026-12-17", to: "2026-12-20" });
  // Read to midnight: today's local work so far is read, so today is checked, as not final.
  expect(window({ readUntil: Date.parse("2026-12-23T00:00:00Z") })).toEqual({ from: "2026-12-17", to: "2026-12-23" });
  expect(window({ readUntil: Date.parse("2026-12-17T06:00:00Z") })).toBeNull();
  expect(window({ readUntil: null })).toBeNull();
});

/* The same figure as the Tokens report offers it, over a real store. */
let root: string, file: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-outside-")); file = path.join(root, "records.sqlite"); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** One response of `total` tokens, as the ingest files it: a fresh thread whose running total is that response. */
function spent(thread: string, at: string, total: number, account: string, engine: "claude" | "codex" = "codex") {
  const store = ActivityStore.open(file);
  try {
    store.transaction(() => commitUsage(store.db, {
      owner: { conversation: thread, project: "repo-fixture", engine, role: "builder", pipelineId: null, stageId: null },
      records: [{ engine, id: thread, at: Date.parse(at), model: "gpt-6.1-sol", tier: "default",
        counts: { input: total / 10, cacheRead: total * 7 / 10, cacheWrite: 0, cacheWrite1h: 0, output: total * 2 / 10, reasoning: total / 10, requests: 1 },
        ...(engine === "codex" ? { cumulative: { total, input: total * 8 / 10, cached: total * 7 / 10, cacheWrite: 0, output: total * 2 / 10, reasoning: total / 10 } } : {}) }],
      attribution: () => ({ account, member: "operator", model: null, tier: null }), malformed: 0, now: NOW,
    }));
  } finally { store.close(); }
}
function readTo(until: number | null) {
  const store = ActivityStore.open(file);
  try { store.setHostState(LOCAL_HOST_KEY, { coveredUntil: until }); } finally { store.close(); }
}
/** Counting reaches back before the range; two Codex accounts, and Claude work that is no part of the figure. */
function seedHost() {
  spent("early", "2026-12-01T10:00:00Z", 1_000, "codex:default");
  // Late on the 20th in UTC, already the 21st in Kyiv: the provider's days are UTC.
  spent("late", "2026-12-20T23:30:00Z", 10_000_000, "codex:default");
  spent("claude", "2026-12-20T12:00:00Z", 50_000_000, "claude:default", "claude");
  readTo(NOW);
}
const reads = (over: Array<Partial<CodexUsageReading>> = []): CodexUsageReading[] => [
  { key: "codex:default", name: "Codex · Main", days: days({ "2026-12-20": 16_100_000, "2026-12-22": 2_000_000 }), stamp: 1, ...over[0] },
  { key: "codex:work", name: "Codex · Work", days: null, stamp: 1, ...over[1] },
];
let asked = 0;
const report = (query = "range=7d", readings = reads(), viewer: Parameters<typeof activityTokensResponse>[1] = { mode: "solo", memberId: null, canChoose: true }) =>
  activityTokensResponse(new URLSearchParams(query), viewer, { now: () => NOW, file: () => file, tz: () => "Europe/Kyiv", aliases: () => ({}),
    canonical: project => project, projectNames: async () => new Map(), roster: () => [], accounts: () => new Map(),
    codexUsage: () => { asked++; return readings; } });

test("the report offers the figure per account and UTC day, apart from the counted totals", async () => {
  seedHost();
  const got = await report();
  expect(got.codexOutside).toEqual({ from: "2026-12-17", to: "2026-12-23", minShare: 0.25, minTokens: 100_000, accounts: [
    { keys: ["codex:default"], names: ["Codex · Main"], days: [{ date: "2026-12-20", tokens: 6_100_000, final: true }, { date: "2026-12-22", tokens: 2_000_000, final: true }] },
    { keys: ["codex:work"], names: ["Codex · Work"], days: null },
  ] });
  // Nothing of the estimate is in the totals, the list or the chart.
  expect(got.totals.input + got.totals.cacheRead + got.totals.cacheWrite + got.totals.output).toBe(60_000_000);
  expect((await report("range=7d&engine=codex")).codexOutside?.accounts).toHaveLength(2);
  expect((await report("range=7d&account=codex%3Adefault")).codexOutside?.accounts.map(account => account.names)).toEqual([["Codex · Main"]]);
});

test("a new reading is shown at once, not held by the cached report", async () => {
  seedHost();
  expect((await report()).codexOutside?.accounts[0]!.days).toHaveLength(2);
  const later = await report("range=7d", reads([{ days: days({ "2026-12-20": 10_000_000 }), stamp: 2 }]));
  expect(later.codexOutside?.accounts[0]!.days).toEqual([]);
});

test("a view of one project, member, role or model, and anyone but the owner, is offered no account figure and reads none", async () => {
  seedHost();
  asked = 0;
  for (const query of ["range=7d&project=repo-fixture", "range=7d&member=operator", "range=7d&role=builder", "range=7d&model=gpt-6.1-sol",
    "range=7d&engine=claude", "range=7d&account=claude%3Adefault"]) {
    expect((await report(query)).codexOutside).toBeNull();
  }
  expect((await report("range=7d", reads(), { mode: "team", memberId: "member-b", canChoose: false })).codexOutside).toBeNull();
  expect((await report("range=7d", reads(), { mode: "team", memberId: "member-b", canChoose: true, workspaceProjects: { allowed: ["repo-fixture"] } })).codexOutside).toBeNull();
  expect(asked).toBe(0);
  const unread = await report("range=7d&account=codex%3Awork");
  expect(unread.codexOutside).toBeNull();
});

test("with no account read, a range before counting or a host not read yet, nothing is offered", async () => {
  seedHost();
  expect((await report("range=7d", reads([{ days: null }]))).codexOutside).toBeNull();
  expect((await report("from=2026-11-01&to=2026-11-07")).codexOutside).toBeNull();
  expect((await report("range=7d", [])).codexOutside).toBeNull();
  readTo(null);
  expect((await report("range=7d&compare=previous")).codexOutside).toBeNull();
});
