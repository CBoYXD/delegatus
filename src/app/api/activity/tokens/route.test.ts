import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tokens-route-"));
const previous = new Map<string, string | undefined>();
for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR", "LLV_CODEX_HOME"]) {
  previous.set(key, process.env[key]); process.env[key] = path.join(sandbox, key); fs.mkdirSync(process.env[key]!, { recursive: true });
}
const { NextRequest } = await import("next/server");
const { GET } = await import("./route");
const { GET: timeGET } = await import("../route");
const { teamStore, resetTeamStoreForTests } = await import("@/lib/team/store");
const { mintSession } = await import("@/lib/team/sessions");
const { ActivityStore, LOCAL_HOST_KEY } = await import("@/lib/activity/store");
const { commitUsage, DAY } = await import("@/lib/activity/tokenStore");
afterAll(() => { resetTeamStoreForTests(); for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key]=value; } fs.rmSync(sandbox, { recursive: true, force: true }); });
function get(query: string, headers: Record<string,string>={}) { return GET(new NextRequest(`http://127.0.0.1/api/activity/tokens?${query}`, { headers: { host: "127.0.0.1", ...headers } })); }
test("the real route rejects cross-origin calls and serves an uncached empty bootstrap", async () => {
  expect((await get("", { origin: "https://evil.example", "sec-fetch-site":"cross-site" })).status).toBe(403);
  const response = await get(""); expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json(); expect(body.params.preset).toBe("7d"); expect(body.coverage.countedFrom).toBeNull();
  expect(JSON.stringify(body)).not.toContain(sandbox);
});
test("the route enforces owner authority on every member/account selector, including after a cached owner read", async () => {
  const team=teamStore(), now=Date.now();
  for (const [id, role] of [["m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","owner"],["m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","member"]] as const) team.insertMember({ id, role, name: role, status:"active", color:"teal", telegram:null, createdAt:new Date(now).toISOString(), createdBy:"claim", revokedAt:null });
  const owner=mintSession(team,"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","claim",{surface:"desktop",browser:"chrome"},now);
  const member=mintSession(team,"m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","claim",{surface:"desktop",browser:"chrome"},now);
  for (const query of ["member=all","member=m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","stack=member","list=member","stack=account","list=account","account=fixture"]) {
    expect((await get(query,{cookie:`llv_member=${owner.value}`})).status).toBe(200);
    const refused=await get(query,{cookie:`llv_member=${member.value}`}); expect(refused.status).toBe(403); expect((await refused.json()).code).toBe("activity_member_forbidden");
  }
  expect((await get("",{cookie:`llv_member=${member.value}`})).status).toBe(200);
});
test("the existing Time route accepts and clamps the same free range to 366 days", async () => {
  const team=teamStore(), now=Date.now(), ownerId="m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  if (!team.member(ownerId)) team.insertMember({ id:ownerId, role:"owner", name:"owner", status:"active", color:"teal", telegram:null, createdAt:new Date(now).toISOString(), createdBy:"claim", revokedAt:null });
  const owner=mintSession(team,ownerId,"claim",{surface:"desktop",browser:"chrome"},now);
  const response=await timeGET(new NextRequest("http://127.0.0.1/api/activity?from=2020-01-01&to=2026-10-17&tz=UTC", {headers:{host:"127.0.0.1",cookie:`llv_member=${owner.value}`}}));
  expect(response.status).toBe(200); const body=await response.json(); expect(body.days).toHaveLength(366);
  expect(body.days.at(-1).date).toBe("2026-10-17");
});
test("an unreadable store returns a generic uncached failure without a private path", async () => {
  const state=process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR=path.join(sandbox,"corrupt-state");
  fs.mkdirSync(path.join(process.env.LLV_STATE_DIR,"activity"),{recursive:true});
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR,"activity","records.sqlite"),"invalid fixture database");
  try {
    const response=await get(""); expect(response.status).toBe(500); expect(response.headers.get("cache-control")).toBe("no-store");
    const body=await response.text(); expect(body).toContain("activity token report unavailable"); expect(body).not.toContain(sandbox);
  } finally {process.env.LLV_STATE_DIR=state;}
});

/** A stand-in `codex` executable: it answers the handshake and the usage read, and writes down every method it is sent. */
function fakeCodex(day: string, log: string): string {
  const file = path.join(sandbox, "codex");
  fs.writeFileSync(file, `#!${process.execPath}
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("codex-cli 0.178.0"); process.exit(0); }
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, message.method + "\\n");
  if (message.id === undefined) return;
  const result = message.method === "account/usage/read" ? { summary: {}, dailyUsageBuckets: [{ startDate: ${JSON.stringify(day)}, tokens: 7000000 }] } : {};
  process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
}).on("close", () => process.exit(0));
`, { mode: 0o755 });
  return file;
}
test("the route reads a signed-in account's daily total for the owner alone, with account/usage/read and no turn", async () => {
  const now = Date.now(), day = new Date(now - 2 * DAY).toISOString().slice(0, 10), log = path.join(sandbox, "codex-methods.log");
  const home = process.env.LLV_CODEX_HOME!;
  fs.writeFileSync(path.join(home, "auth.json"), "{}", { mode: 0o600 });
  const before = process.env.LLV_CODEX_BINARY;
  process.env.LLV_CODEX_BINARY = fakeCodex(day, log);
  const store = ActivityStore.open();
  try {
    const counts = { input: 100_000, cacheRead: 700_000, cacheWrite: 0, cacheWrite1h: 0, output: 200_000, reasoning: 0, requests: 1 };
    for (const [thread, at] of [["early", now - 10 * DAY], ["counted", Date.parse(`${day}T12:00:00Z`)]] as const) {
      store.transaction(() => commitUsage(store.db, { owner: { conversation: thread, project: "repo-fixture", engine: "codex", role: "builder", pipelineId: null, stageId: null },
        records: [{ engine: "codex", id: thread, at, model: "gpt-6.1-sol", tier: "default", counts, cumulative: { total: 1_000_000, input: 800_000, cached: 700_000, cacheWrite: 0, output: 200_000, reasoning: 0 } }],
        attribution: () => ({ member: "operator", account: "codex:default", model: null, tier: null }), malformed: 0, now }));
    }
    store.setHostState(LOCAL_HOST_KEY, { coveredUntil: now });
  } finally { store.close(); }
  const team = teamStore();
  const cookie = (id: string) => ({ cookie: `llv_member=${mintSession(team, id, "claim", { surface: "desktop", browser: "chrome" }, now).value}` });
  const owner = cookie("m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), member = cookie("m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  try {
    const refused = await (await get("", member)).text();
    expect(JSON.parse(refused).codexOutside).toBeNull();
    expect(refused).not.toContain("Codex · ");
    expect(fs.existsSync(log)).toBe(false);
    // The first answer does not wait for the read; a later refresh carries it.
    expect((await (await get("", owner)).json()).codexOutside).toBeNull();
    let body = null;
    for (let tries = 0; tries < 200 && !body?.codexOutside; tries++) { await Bun.sleep(50); body = await (await get("", owner)).json(); }
    expect(body.codexOutside.accounts).toEqual([{ keys: ["codex:default"], names: ["Codex · Main"], days: [{ date: day, tokens: 6_000_000, final: true }] }]);
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["initialize", "initialized", "account/usage/read"]);
  } finally {
    if (before === undefined) delete process.env.LLV_CODEX_BINARY; else process.env.LLV_CODEX_BINARY = before;
    fs.rmSync(path.join(home, "auth.json"), { force: true });
  }
}, 60_000);
