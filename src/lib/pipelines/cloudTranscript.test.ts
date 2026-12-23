import { expect, test } from "bun:test";
import { buildFeed, type Item } from "@/components/feed/parse";
import type { AccountContext } from "@/lib/accounts/contracts";
import type { FileEntry } from "@/lib/types";
import { HostedCloudError, HostedLoginChanged, HostedRateLimit, HostedReplyTooLarge, withoutSecrets } from "./cloudHostedErrors";
import type { CloudRuntime, CloudStageClient, CloudTranscriptEntry, CloudTranscriptInput, CloudTranscriptPage } from "./cloudStage";
import { CloudTranscriptRefusal, createCloudTranscriptReader, transcriptCleaner, transcriptSteps } from "./cloudTranscript";
import type { CloudTranscriptStep } from "./cloudTranscriptContract";
import type { Pipeline } from "./types";

const AT = "2026-11-01T17:20:00.000Z";
const entry = (id: string, payload: Record<string, unknown>, at: string | null = AT): CloudTranscriptEntry => ({ id, at, payload });
const page = (entries: CloudTranscriptEntry[], secrets: string[] = []): CloudTranscriptPage => ({ entries: [...entries].reverse(), before: null, scrub: value => withoutSecrets(value, secrets) });
const drawn = (runtime: CloudRuntime, steps: CloudTranscriptStep[]): Item[] => {
  const engine = runtime === "claude-cloud" ? "claude" : "codex";
  return buildFeed({ engine, fmt: engine, path: "cloud:fixture", activity: "idle" } as FileEntry, steps.flatMap(step => step.lines), false, "").items;
};
const convert = (runtime: CloudRuntime, entries: CloudTranscriptEntry[], secrets?: string[]) => transcriptSteps(runtime, page(entries, secrets));
/* Built from pieces: a whole credential shape in a committed file is what the privacy gate refuses. */
const planted = {
  provider: ["sk", "ant", "plantedplantedplanted"].join("-"),
  forge: ["ghp", "plantedPLANTEDplantedPLANTED0000"].join("_"),
  basic: ["cGxhbnRlZDpw", "bGFudGVk"].join(""),
  word: ["planted", "pass", "phrase"].join("-"),
};
const loginSecrets = ["login-value-fixture", "organization-fixture", "sender-account-fixture"];

/* ── Conversion ── */

test("Claude events draw as the feed draws a local conversation: input, prose, a command with its result", async () => {
  const steps = await convert("claude-cloud", [
    entry("1", { type: "env_manager_log" }),
    entry("2", { type: "user", uuid: "u1", message: { role: "user", content: "Input part 1/1\n\nBuild it" } }),
    entry("3", { type: "system", subtype: "init", model: "claude-opus-5-5" }),
    entry("4", { type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Reading the brief." }] } }),
    entry("5", { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "Bash", input: { command: "git status" } }] } }),
    entry("6", { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "clean tree", is_error: false }] }, tool_use_result: { stdout: "clean tree", stderr: "", interrupted: false } }),
    entry("7", { type: "result", subtype: "success", is_error: false, result: "" }),
  ]);
  expect(steps.map(step => [step.id, step.kind, step.lines.length])).toEqual([["1", "step", 0], ["2", "input", 1], ["3", "step", 0], ["4", "step", 1], ["5", "step", 1], ["6", "step", 1], ["7", "step", 0]]);
  const items = drawn("claude-cloud", steps);
  expect(items.map(item => item.kind)).toEqual(["sysmsg", "prose", "tool"]);
  expect(items[0]).toMatchObject({ kind: "sysmsg", text: "Input part 1/1\n\nBuild it" });
  expect(items[2]).toMatchObject({ kind: "tool", command: "git status", status: "ok" });
  expect(JSON.stringify(items[2])).toContain("clean tree");
});

test("a Claude failure keeps its words, whichever field carries them", async () => {
  const items = drawn("claude-cloud", await convert("claude-cloud", [
    entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "call_1", name: "Bash", input: { command: "false" } }] } }),
    entry("2", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", content: [], is_error: true }] }, tool_use_result: "Error: Exit code 7\nno such target" }),
    entry("3", { type: "result", subtype: "error_during_execution", is_error: true, result: "The session ran out of turns" }),
  ]));
  expect(items[0]).toMatchObject({ kind: "tool", status: "err" });
  expect(JSON.stringify(items[0])).toContain("no such target");
  expect(items[1]).toMatchObject({ kind: "sysmsg", text: "error_during_execution: The session ran out of turns" });
});

test("steps of a Claude subagent are left out, its call stays", async () => {
  const steps = await convert("claude-cloud", [
    entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "agent_1", name: "Agent", input: { description: "Look", prompt: "Look around" } }] } }),
    entry("2", { type: "assistant", parent_tool_use_id: "agent_1", message: { content: [{ type: "text", text: "I am the subagent" }] } }),
    entry("3", { type: "user", parent_tool_use_id: "agent_1", message: { content: "subagent prompt" } }),
    entry("4", { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Back in the stage" }] } }),
  ]);
  expect(steps.map(step => step.lines.length)).toEqual([1, 0, 0, 1]);
  expect(drawn("claude-cloud", steps).map(item => item.kind)).toEqual(["tool", "prose"]);
});

test("Codex items draw with their own times, and a command updates its row when it ends", async () => {
  const running = { type: "commandExecution", id: "item_2", command: "bun test", cwd: "/workspace/project", status: "inProgress", commandActions: [] };
  const entries = [
    entry("item_0", { type: "userMessage", id: "item_0", content: [{ type: "text", text: "Review the lane", text_elements: [] }] }),
    entry("item_1", { type: "agentMessage", id: "item_1", text: "Running the tests." }),
    entry("item_2", running),
  ];
  const steps = await convert("codex-cloud", entries);
  expect(steps.map(step => step.kind)).toEqual(["input", "step", "step"]);
  const items = drawn("codex-cloud", steps);
  expect(items.map(item => item.kind)).toEqual(["sysmsg", "prose", "tool"]);
  expect(items[0]).toMatchObject({ text: "Review the lane" });
  expect(items[2]).toMatchObject({ command: "bun test", status: "run", ts: AT });
  const finished = await convert("codex-cloud", [{ ...entry("item_2", { ...running, status: "failed", exitCode: 1, aggregatedOutput: "1 fail" }), endedAt: "2026-11-01T17:20:09.000Z" }]);
  const ended = drawn("codex-cloud", [...steps.slice(0, 2), ...finished]);
  expect(ended[2]).toMatchObject({ status: "err", exitCode: 1, durationMs: 9_000 });
  expect(JSON.stringify(ended[2])).toContain("1 fail");
});

test("Codex file changes, tool calls and reasoning reach their own rows", async () => {
  const items = drawn("codex-cloud", await convert("codex-cloud", [
    entry("r", { type: "reasoning", id: "r", summary: ["Compare the two readers"], content: [] }),
    entry("f", { type: "fileChange", id: "f", status: "completed", changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-old line\n+new line" }] }),
    entry("m", { type: "agentMessage", id: "m", text: "Changed one file." }),
    entry("t", { type: "mcpToolCall", id: "t", server: "docs", tool: "find", arguments: { query: "tail" }, status: "completed", result: { content: [{ type: "text", text: "two hits" }] } }),
  ]));
  expect(items.map(item => item.kind)).toEqual(["think", "tool", "prose", "tool"]);
  expect(JSON.stringify(items[1])).toContain("new line");
  expect(JSON.stringify(items[3])).toContain("two hits");
});

test("neither provider's stage input is ever the operator's message, whatever it claims about itself", async () => {
  const claude = drawn("claude-cloud", await convert("claude-cloud", [
    entry("1", { type: "user", promptSource: "typed", origin: { kind: "human" }, message: { content: "claims to be typed" } }),
    entry("2", { type: "user", message: { content: [{ type: "text", text: "as a block" }] } }),
  ]));
  const codex = drawn("codex-cloud", await convert("codex-cloud", [entry("1", { type: "userMessage", id: "1", content: [{ type: "text", text: "plain words" }] })]));
  for (const item of [...claude, ...codex]) expect(item.kind).toBe("sysmsg");
  expect([claude.length, codex.length]).toEqual([2, 1]);
});

test("a picture becomes a word, so no row asks this machine or the provider for one", async () => {
  const claude = await convert("claude-cloud", [
    entry("1", { type: "assistant", message: { content: [{ type: "tool_use", id: "call_1", name: "Read", input: { file_path: "/root/shot.png" } }] } }),
    entry("2", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call_1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } }] }] } }),
  ]);
  const codex = await convert("codex-cloud", [
    entry("v", { type: "imageView", id: "v", path: "/workspace/project/shot.png" }),
    entry("g", { type: "imageGeneration", id: "g", status: "completed", revisedPrompt: "A lighthouse", result: "QUJD", savedPath: "/workspace/project/made.png" }),
    entry("d", { type: "dynamicToolCall", id: "d", tool: "capture", arguments: {}, status: "completed", contentItems: [{ type: "inputImage", imageUrl: "data:image/png;base64,QUJD" }] }),
  ]);
  for (const [runtime, steps] of [["claude-cloud", claude], ["codex-cloud", codex]] as const) {
    const items = JSON.stringify(drawn(runtime, steps));
    expect(items).toContain("[image]");
    expect(items).not.toContain('"type":"image"');
    expect(JSON.stringify(steps)).not.toContain("QUJD");
  }
  expect(JSON.stringify(codex)).not.toContain("made.png");
});

/* ── Redaction ── */

test("planted secrets in messages, commands, output and arguments never reach a line", async () => {
  const { provider, forge, basic, word } = planted, [login, organization, sender] = loginSecrets;
  const everywhere = `${provider} ${forge} ${login} ${organization} ${sender}`;
  const assigned = (name: string, value: string) => [name, value].join("=");
  const command = `curl -H "Authorization: Basic ${basic}" https://${["user", word].join(":")}@host.invalid/x --password ${word}; export ${assigned("API_KEY", `'${word} two'`)}`;
  const steps = [
    ...await convert("claude-cloud", [
      entry("1", { type: "user", message: { content: `input ${everywhere}` } }),
      entry("2", { type: "assistant", message: { content: [{ type: "text", text: `says ${everywhere}` }, { type: "thinking", thinking: everywhere }, { type: "tool_use", id: "c", name: "Bash", input: { command, env: { api_key: word, [forge]: "x" } } }] } }),
      entry("3", { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c", content: [{ type: "text", text: `out ${everywhere} ${assigned("password", word)}` }] }] }, tool_use_result: { stdout: everywhere } }),
      entry("4", { type: "result", subtype: "error_during_execution", is_error: true, result: everywhere }),
    ], loginSecrets),
    ...await convert("codex-cloud", [
      entry("1", { type: "userMessage", id: "1", content: [{ type: "text", text: everywhere }] }),
      entry("2", { type: "agentMessage", id: "2", text: everywhere }),
      entry("3", { type: "commandExecution", id: "3", command: ["curl", "--password", word, "-H", `Authorization: Basic ${basic}`], cwd: "/workspace", status: "completed", aggregatedOutput: everywhere }),
      entry("4", { type: "fileChange", id: "4", status: "completed", changes: [{ path: ".env", kind: { type: "add" }, diff: `+${assigned("SERVICE_TOKEN", word)}\n+${forge}` }] }),
      entry("5", { type: "mcpToolCall", id: "5", server: "s", tool: "t", arguments: { password: word, nested: [{ note: provider }] }, status: "completed", result: { content: [{ type: "text", text: forge }] } }),
      entry("6", { type: "somethingNew", id: "6", note: everywhere }),
    ], loginSecrets),
  ];
  const reply = JSON.stringify(steps);
  for (const secret of [...Object.values(planted), ...loginSecrets]) expect(reply).not.toContain(secret);
  // The words around them stay readable.
  expect(reply).toContain("says ");
  expect(reply).toContain("host.invalid");
});

test("a private key cut off before its end is removed, and encoded data is counted instead of sent", async () => {
  const clean = transcriptCleaner(value => value);
  const begin = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  expect(clean(`before\n${begin}\nQUJDQUJD\nQUJD`)).toBe("before\n[redacted]");
  expect(clean(`BLOCK 1 ${"QUJD".repeat(500)} end`)).toBe("BLOCK 1 [2000 encoded characters] end");
  const long = clean("word ".repeat(60_000));
  expect(long.length).toBeLessThan(200_010);
  expect(long).toEndWith("[…]");
});

test("one hostile page of long unbroken text is cleaned in bounded time", async () => {
  const clean = transcriptCleaner(value => value);
  const hostile = [`${"a".repeat(90)}.`.repeat(600), `${"a".repeat(290)} `.repeat(200), "token".repeat(12_000)];
  const started = performance.now();
  for (const value of hostile) expect(clean(`${value} ${["password", "planted"].join("=")}`)).not.toContain("planted");
  expect(performance.now() - started).toBeLessThan(5_000);
});

/* ── The read ── */

const HEAD = "a".repeat(40);
const account = (accountId = "account-a", home = "home-a"): AccountContext => ({ engine: "claude", accountId, kind: "managed", home, transcriptRoot: home, env: { NODE_ENV: "test" } });
function lane(runtime: CloudRuntime = "claude-cloud", cloud: Record<string, unknown> = {}, attempt: Record<string, unknown> = {}): Pipeline {
  return { id: "lane-1", project: "repo-fixture", stages: [{ id: "build", kind: "run", runtime, effectiveRole: { model: "m" } }], closedAt: null,
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "running", startedAt: AT, completedAt: null, effectiveRole: { model: "m" }, definition: { runtime }, ...attempt,
      cloud: { phase: "polling", environmentId: "environment", branch: "pipeline/x", headSha: HEAD, taskId: "cse_fixture0001", taskUrl: "https://example.com/t", thread: { threadId: "cse_fixture0001", turnId: "turn" },
        accountId: "account-a", environmentPrincipal: "f".repeat(64), polls: 0, failures: 1, model: null, ...cloud } }] }] } as unknown as Pipeline;
}
function reader(read: (input: CloudTranscriptInput) => Promise<CloudTranscriptPage>, options: { pipeline?: Pipeline | null; account?: () => AccountContext | null } = {}) {
  let clock = 1_000_000;
  const calls: CloudTranscriptInput[] = [];
  const pipeline = options.pipeline === undefined ? lane() : options.pipeline;
  const call = createCloudTranscriptReader({
    pipeline: () => pipeline, account: options.account ?? (() => account()), now: () => clock,
    client: () => ({ readTranscript: (input: CloudTranscriptInput) => { calls.push(input); return read(input); } }) as unknown as CloudStageClient,
  });
  return { calls, pipeline, advance: (ms: number) => { clock += ms; },
    read: (overrides: Partial<Parameters<typeof call>[0]> = {}) => call({ pipelineId: "lane-1", stageId: "build", attempt: 1, before: null, limit: 20, signal: new AbortController().signal, ...overrides }) };
}
const refusal = (promise: Promise<unknown>) => promise.then(() => { throw new Error("expected a refusal"); }, (error: CloudTranscriptRefusal) => { expect(error).toBeInstanceOf(CloudTranscriptRefusal); return error; });
const said = (id: string, words: string) => entry(id, { type: "assistant", message: { content: [{ type: "text", text: words }] } });

test("a page is answered oldest first, with the submitting login's identity handed to the transport", async () => {
  const f = reader(async () => ({ entries: [said("2", "second"), said("1", "first")], before: "older", scrub: value => value }));
  const reply = await f.read();
  expect(reply.steps.map(step => step.id)).toEqual(["1", "2"]);
  expect({ before: reply.before, live: reply.live }).toEqual({ before: "older", live: true });
  expect(f.calls[0]).toMatchObject({ taskId: "cse_fixture0001", environmentPrincipal: "f".repeat(64), before: null, limit: 20 });
});

test.each([
  ["completed stage", lane("claude-cloud", { phase: "completed" }, { state: "passed", completedAt: AT }), false],
  ["failed stage", lane("codex-cloud", { phase: "failed", error: "x" }, { state: "failed", completedAt: AT }), false],
  ["finished turn whose diff is still being saved", lane("codex-cloud", { save: { failures: 0, nextAt: AT, completed: true } }), false],
  ["Codex turn seen completed", lane("codex-cloud", { observed: { state: "completed", at: AT } }), false],
  ["Codex turn seen running", lane("codex-cloud", { observed: { state: "pending", at: AT } }), true],
] as const)("a %s says whether more steps may come", async (_name, pipeline, live) => {
  expect((await reader(async () => page([]), { pipeline }).read()).live).toBe(live);
});

test("a 429 rests the whole account for its Retry-After, or a minute, without another request", async () => {
  let wait: number | null = 7_000;
  const pipeline = lane(), before = structuredClone(pipeline);
  const f = reader(async () => { if (wait !== undefined) throw new HostedRateLimit("Claude Cloud read answered 429", "unavailable", wait); return page([]); }, { pipeline });
  expect(await refusal(f.read())).toMatchObject({ code: "rate_limited", retryAfterMs: 7_000 });
  f.advance(3_000);
  expect(await refusal(f.read({ before: "older" }))).toMatchObject({ code: "rate_limited", retryAfterMs: 4_000 });
  expect(f.calls).toHaveLength(1);
  f.advance(4_000);
  wait = null;
  expect(await refusal(f.read())).toMatchObject({ code: "rate_limited", retryAfterMs: 60_000 });
  expect(f.calls).toHaveLength(2);
  // Watching never touches the stage's own record, its failure count included.
  expect(pipeline).toEqual(before);
});

test("a changed login is refused, and so is an account the project may no longer use", async () => {
  expect((await refusal(reader(async () => { throw new HostedLoginChanged("Claude Cloud"); }).read())).code).toBe("login_changed");
  const f = reader(async () => page([]), { account: () => null });
  expect((await refusal(f.read())).code).toBe("account_unavailable");
  expect(f.calls).toHaveLength(0);
});

test("the account is judged again before each remote read, so one swapped meanwhile stops it", async () => {
  let current = account();
  const f = reader(async input => { current = account("account-a", "home-b"); input.assertCurrent(); return page([]); }, { account: () => current });
  expect((await refusal(f.read())).code).toBe("account_unavailable");
});

test.each([
  ["an unknown lane", null, {}],
  ["another stage", undefined, { stageId: "other" }],
  ["another attempt", undefined, { attempt: 2 }],
  ["a stage that moved to this machine", lane("claude-cloud", { fallback: { at: AT, reason: "x" } }), {}],
  ["a task without a session", lane("claude-cloud", { thread: undefined }), {}],
] as const)("%s has no cloud session to read", async (_name, pipeline, overrides) => {
  const f = reader(async () => page([]), { pipeline });
  expect((await refusal(f.read(overrides))).code).toBe("not_found");
  expect(f.calls).toHaveLength(0);
});

test("provider failures carry no provider text", async () => {
  const error = await refusal(reader(async () => { throw new HostedCloudError("private provider words", "invalid"); }).read());
  expect({ code: error.code, message: error.message }).toEqual({ code: "unavailable", message: "The provider did not answer the read" });
});

test("a page over the byte limit is asked for again with fewer steps", async () => {
  const f = reader(async input => { if (input.limit > 6) throw new HostedReplyTooLarge("Claude Cloud"); return page([said("1", "fits")]); });
  expect((await f.read({ limit: 100 })).steps).toHaveLength(1);
  expect(f.calls.map(call => call.limit)).toEqual([100, 25, 6]);
  expect((await refusal(reader(async () => { throw new HostedReplyTooLarge("Claude Cloud"); }).read({ limit: 1 }))).code).toBe("unavailable");
});

test("identical reads share one request, two run at once, and the rest wait their turn", async () => {
  const gates: (() => void)[] = [];
  const f = reader(input => new Promise(resolve => gates.push(() => resolve(page([said(input.before ?? "new", "x")])))));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const reads = [f.read(), f.read(), f.read({ before: "a" }), f.read({ before: "b" })];
  await settle();
  expect(f.calls.map(call => call.before)).toEqual([null, "a"]);
  gates[0]!(); await settle();
  expect(f.calls.map(call => call.before)).toEqual([null, "a", "b"]);
  gates[1]!(); gates[2]!();
  expect((await Promise.all(reads)).map(reply => reply.steps[0]!.id)).toEqual(["new", "new", "a", "b"]);
  // Nothing is kept: the same question later is a new request.
  const again = f.read(); await settle(); gates[3]!(); await again;
  expect(f.calls).toHaveLength(4);
});

test("a read stops at the provider once every window that asked is gone, and frees its slot", async () => {
  const f = reader(input => new Promise((_resolve, reject) => input.signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true })));
  const first = new AbortController(), second = new AbortController(), queued = new AbortController();
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const reads = [f.read({ signal: first.signal }), f.read({ signal: second.signal }), f.read({ before: "a", signal: second.signal }), f.read({ before: "b", signal: queued.signal })].map(refusal);
  await settle();
  first.abort(); await settle();
  expect(f.calls[0]!.signal.aborted).toBe(false);
  queued.abort(); second.abort();
  await Promise.all(reads);
  expect(f.calls.map(call => call.signal.aborted)).toEqual([true, true]);
  void f.read().catch(() => undefined); void f.read({ before: "c" }).catch(() => undefined);
  await settle();
  expect(f.calls).toHaveLength(4);
});
