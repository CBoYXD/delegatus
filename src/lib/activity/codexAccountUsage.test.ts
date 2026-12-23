import { expect, spyOn, test } from "bun:test";

import { CODEX_USAGE_RETRY_MS, CODEX_USAGE_TTL_MS, createCodexAccountUsage, type CodexUsageDependencies } from "./codexAccountUsage";

/* The page's read of each account's daily total, over fake app-server clients:
   invented accounts, a clock the test moves and no process. */

const account = (id: string, over: Partial<ReturnType<CodexUsageDependencies["accounts"]>[number]> = {}) =>
  ({ id, label: `Label ${id}`, home: `/fixture/homes/${id}`, createdAt: 1, authPresent: true, ...over });
const days = (tokens: number) => new Map([["2026-12-20", tokens]]);
type Answer = Map<string, number> | null | Error;

function world(accounts: ReturnType<typeof account>[] = [account("alpha"), account("beta")]) {
  const state = { now: 1_000_000, accounts, answers: new Map<string, Answer>(), starts: [] as string[], closed: 0, hold: null as Promise<void> | null };
  const usage = createCodexAccountUsage({
    accounts: () => state.accounts,
    now: () => state.now,
    start: async home => {
      state.starts.push(home);
      await state.hold;
      return {
        readDailyUsage: async () => {
          const answer = state.answers.has(home) ? state.answers.get(home)! : days(1);
          if (answer instanceof Error) throw answer;
          return answer;
        },
        close: () => { state.closed++; },
      };
    },
  });
  const read = () => usage.readings().map(reading => [reading.key, reading.days && [...reading.days.values()]]);
  return { state, usage, read };
}

test("the answer never waits: the first one has no figures, and one read per account fills the next", async () => {
  const { state, usage, read } = world();
  const gate = Promise.withResolvers<void>();
  state.hold = gate.promise;
  expect(read()).toEqual([["codex:alpha", null], ["codex:beta", null]]);
  read();
  expect(state.starts).toEqual(["/fixture/homes/alpha", "/fixture/homes/beta"]);
  gate.resolve();
  await usage.settled();
  expect(read()).toEqual([["codex:alpha", [1]], ["codex:beta", [1]]]);
  expect(usage.readings().map(reading => reading.name)).toEqual(["Codex · Label alpha", "Codex · Label beta"]);
  expect(state.closed).toBe(2);
});

test("a reading is reused until it ages, and the held one is served while it is read again", async () => {
  const { state, usage, read } = world([account("alpha")]);
  read(); await usage.settled();
  const stamp = usage.readings()[0]!.stamp;
  state.now += CODEX_USAGE_TTL_MS - 1;
  read(); await usage.settled();
  expect(state.starts).toHaveLength(1);
  state.now += 1;
  state.answers.set("/fixture/homes/alpha", days(2));
  expect(read()).toEqual([["codex:alpha", [1]]]);
  await usage.settled();
  expect(state.starts).toHaveLength(2);
  expect(read()).toEqual([["codex:alpha", [2]]]);
  expect(usage.readings()[0]!.stamp).toBeGreaterThan(stamp);
});

test("one account's failure leaves the other's figure, names nobody in the log and is retried later, not every time", async () => {
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { state, usage, read } = world();
    state.answers.set("/fixture/homes/alpha", new Error("no such login for /fixture/homes/alpha person@example.invalid"));
    read(); await usage.settled();
    expect(read()).toEqual([["codex:alpha", null], ["codex:beta", [1]]]);
    expect(state.closed).toBe(2);
    state.now += CODEX_USAGE_RETRY_MS - 1;
    read(); await usage.settled();
    expect(state.starts).toHaveLength(2);
    state.now += 1;
    read(); await usage.settled();
    expect(state.starts.filter(home => home.endsWith("alpha"))).toHaveLength(2);
    const lines = logged.mock.calls.flat().join("\n");
    expect(logged.mock.calls).toHaveLength(1);
    for (const secret of ["alpha", "Label", "example.invalid", "fixture"]) expect(lines).not.toContain(secret);
  } finally { logged.mockRestore(); }
});

test("a later failure drops the figure the account had, and so does an answer with no daily figures", async () => {
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { state, usage, read } = world([account("alpha")]);
    read(); await usage.settled();
    state.answers.set("/fixture/homes/alpha", null);
    state.now += CODEX_USAGE_TTL_MS;
    read(); await usage.settled();
    expect(read()).toEqual([["codex:alpha", null]]);
  } finally { logged.mockRestore(); }
});

test("a signed-out account is listed as unread and starts nothing", async () => {
  const { state, usage, read } = world([account("alpha", { authPresent: false })]);
  expect(read()).toEqual([["codex:alpha", null]]);
  await usage.settled();
  expect(state.starts).toEqual([]);
});

test("a removed or replaced account takes its reading with it", async () => {
  const { state, usage, read } = world();
  read(); await usage.settled();
  state.accounts = [account("beta", { createdAt: 2 })];
  expect(read()).toEqual([["codex:beta", null]]);
  await usage.settled();
  state.accounts = [account("alpha"), account("beta", { createdAt: 2 })];
  expect(read()).toEqual([["codex:alpha", null], ["codex:beta", [1]]]);
});

test("a read that never answers ends at its deadline, and the client it later gets is closed", async () => {
  const logged = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const gate = Promise.withResolvers<void>();
    let closed = 0, asked = 0;
    const usage = createCodexAccountUsage({ accounts: () => [account("alpha")], now: () => 0, deadlineMs: 5,
      start: async () => { await gate.promise; return { readDailyUsage: async () => { asked++; return days(1); }, close: () => { closed++; } }; } });
    usage.readings();
    await usage.settled();
    expect(usage.readings()[0]!.days).toBeNull();
    gate.resolve();
    await Bun.sleep(1);
    expect([closed, asked]).toEqual([1, 0]);
  } finally { logged.mockRestore(); }
});

test("an account list that cannot be read offers nothing and fails no page", () => {
  const usage = createCodexAccountUsage({ accounts: () => { throw new Error("store unreadable"); } });
  expect(usage.readings()).toEqual([]);
});

test("with provider probes switched off, no account is listed and nothing is started", () => {
  const before = process.env.LLV_ACCOUNT_QUOTA_DISABLED;
  process.env.LLV_ACCOUNT_QUOTA_DISABLED = "1";
  try {
    let started = 0;
    const usage = createCodexAccountUsage({ start: async () => { started++; throw new Error("unexpected"); } });
    expect(usage.readings()).toEqual([]);
    expect(started).toBe(0);
  } finally {
    if (before === undefined) delete process.env.LLV_ACCOUNT_QUOTA_DISABLED;
    else process.env.LLV_ACCOUNT_QUOTA_DISABLED = before;
  }
});
