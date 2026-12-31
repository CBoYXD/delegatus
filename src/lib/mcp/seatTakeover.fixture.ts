/* A synthetic project whose seat was just replaced, over the real stores: the
   seat record, the agent registry, both transcripts, lanes, tasks, orders and
   tick settings (docs/design/seat-takeover-read.md). Every text is invented. */
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AttentionCallerAuthority } from "@/lib/attention/callerAuthority";
import type { MessageOrigin } from "@/lib/runtime/messageOrigin";
import type { Pipeline, PipelineCursorState } from "@/lib/pipelines/types";
import type { BoardTask, TaskHold } from "@/lib/tasks/types";
import type { ViewerMcpDomainDependencies } from "./bindings";
import type { McpToolCallContext, McpToolResult } from "./server";

/* Roots are set before anything resolves state, so nothing here can reach the
   operator's own directories (#1905). */
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-takeover-"));
const directories = ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "LLV_STATE_DIR", "TMPDIR"];
const previous = Object.fromEntries([...directories, "CODEX_HOME", "LLV_VIEWER_CONTROL_URL", "LLV_RUNTIME_HOST_SOCKET", "LLV_RUNTIME_HOST_CONTROL_SOCKET"].map(key => [key, process.env[key]]));
for (const key of directories) {
  process.env[key] = path.join(sandbox, key);
  fs.mkdirSync(process.env[key]!, { recursive: true });
}
delete process.env.CODEX_HOME;
process.env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
process.env.LLV_RUNTIME_HOST_SOCKET = path.join(sandbox, "absent.sock");
process.env.LLV_RUNTIME_HOST_CONTROL_SOCKET = path.join(sandbox, "absent-control.sock");

const { agentRegistry, closeAgentRegistryForTests } = await import("@/lib/agent/registry");
const { recordChatDecision } = await import("@/lib/decisions/chatDecision");
const { recordOrder, strikeOrders } = await import("@/lib/decisions/orders");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
const { encodeCodexStructuredUserText } = await import("@/lib/runtime/codexStructuredUserText.server");
const { resetLegacyDocumentStoresForTests } = await import("@/lib/state/legacyDocumentStore");
const { closeStateWriterConnections, initializeStateCollections } = await import("@/lib/state/sqliteStateStore");
const { buildPipeline, savePipelines } = await import("@/lib/pipelines/store");
const { defaultSeatTickSettings, writeSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
const { codexSessionRoots } = await import("@/lib/accounts/codex");
const { saveTasks } = await import("@/lib/tasks/store");
const { productionDomainDependencies, viewerMcpBindings, viewerMcpToolPolicy } = await import("./bindings");
const { createMcpToolService, MemoryMcpReceiptStore } = await import("./server");
const { withWorkspaceMcpFence } = await import("./workspaceFence");

export const AT = "2026-12-20T10:00:00.000Z";
export const NOW = Date.parse(AT) + 6 * 60 * 60_000;
export const at = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
export const FIRST_KEY = "req_takeover_first_01", KEY = "req_takeover_second_02";
export const stateFile = () => path.join(process.env.LLV_STATE_DIR!, "state.sqlite");
export function cleanup(): void {
  closeAgentRegistryForTests();
  closeStateWriterConnections();
  resetLegacyDocumentStoresForTests();
  for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(sandbox, { recursive: true, force: true });
}

let sequence = 0;
// The reader's own root: Bun fixes the home directory at startup, before the lines above.
const SESSIONS = path.join(codexSessionRoots()[0]!, "2026", "12", "20");

/** `via` null is an unproven author: the row carries no delivery evidence. */
export interface Turn { role: "user" | "assistant"; text: string; minute: number; via?: MessageOrigin | null }

export async function writeTranscript(file: string, turns: readonly Turn[]): Promise<void> {
  const rows = [];
  for (const turn of turns) {
    const text = turn.role === "user" && turn.via ? await encodeCodexStructuredUserText(turn.text, undefined, null, turn.via) : turn.text;
    rows.push(turn.role === "user"
      ? { type: "response_item", timestamp: at(turn.minute), payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }
      : { type: "event_msg", timestamp: at(turn.minute), payload: { type: "agent_message", message: text } });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
}

export async function conversation(turns: readonly Turn[] = []) {
  const id = `${String(++sequence).padStart(8, "0")}-1111-4111-8111-${String(sequence).padStart(12, "0")}`;
  const file = path.join(SESSIONS, `rollout-2026-12-20T10-00-00-${id}.jsonl`);
  await writeTranscript(file, turns);
  return { id: agentRegistry().ensureConversation("codex", file, "fixture-account").id as string, file };
}

export function begin(project: string, conversationId: string, clientRequestId: string, now = AT) {
  return beginOrchestratorSeatIntent({ project, conversationId, clientRequestId, mandate: "Run the fixture board.", mode: "existing", now, promptVersion: null });
}
export function commit(project: string, conversationId: string, clientRequestId: string, now = AT) {
  const result = completeOrchestratorSeatIntent({ project, conversationId, clientRequestId, path: null, now });
  if (result.kind !== "activated") throw new Error(`fixture seat: ${result.kind}`);
}
export function designate(project: string, conversationId: string, clientRequestId: string, now = AT) {
  begin(project, conversationId, clientRequestId, now);
  commit(project, conversationId, clientRequestId, now);
}

export interface OrderWords { words: string; quote?: string; question?: string; comment?: string; scope?: "project" | "machine"; replaces?: string; minute: number }
/** One operator order through the writers `record_operator_decision` uses. */
export function giveOrder(project: string, seat: string, { words, quote = words, question = words, comment, scope = "project", replaces, minute }: OrderWords): string {
  const recordedAt = at(minute);
  const db = new Database(stateFile());
  try {
    return db.transaction(() => {
      const { decisionId } = recordChatDecision(db, { project, conversationId: seat, answeredBy: "operator", question, decision: words, ...(comment ? { comment } : {}),
        message: { messageRef: `takeover-order-${++sequence}`, clientMessageId: "fixture", at: recordedAt, quote, voice: false } }, recordedAt);
      return recordOrder(db, { decisionId, givenBy: "operator", recordedAt, ends: replaces ? [replaces] : [], endedNotes: [], reaches: () => true,
        terms: { scope, project, taskId: null, term: "changed", until: null, about: null } }).order!.id;
    })();
  } finally { db.close(); }
}

/** The operator strikes an order out, which is how a machine order leaves the next project's list. */
export function strikeOrder(id: string): void {
  const db = new Database(stateFile());
  try { strikeOrders(db, [id], [], at(359)); } finally { db.close(); }
}

const RUN = { roleId: null, engine: "claude" as const, model: "opus", effort: "high", access: "read-write" as const, promptScaffold: null };
export function lane(project: string, id: string, patch: Partial<Pipeline> = {}): Pipeline {
  const stage = (name: string, next: string | null) => ({ id: name, kind: "run" as const, prompt: `Do the ${name} step of the synthetic lane.`, next, effectiveRole: RUN });
  const row = buildPipeline({ id, task: `Synthetic lane ${id}`, project, repoDir: "/srv/work/repo", stages: [stage("build", "review"), stage("review", null)],
    srcPath: null, srcConversationId: null, now: AT, state: "draft" });
  return Object.assign(row, { state: "running", cursor: cursorAt("build", "running") }, patch);
}
export const cursorAt = (stageId: string, state: PipelineCursorState) => ({ stageId, state, input: null, activatedBy: null }) as Pipeline["cursor"];
export const heldTask = (project: string, id: string, hold: Partial<TaskHold> | null, patch: Partial<BoardTask> = {}) => ({
  id, project, status: "assigned", text: `Synthetic task ${id}`, placement: "auto", assignments: [], createdAt: AT, updatedAt: AT,
  ...(hold ? { hold: { kind: "operator", note: "Waits for the answer.", since: AT, by: "agent", ...hold } } : {}), ...patch }) as unknown as BoardTask;

export interface World { project: string; predecessor: { id: string; file: string }; successor: { id: string; file: string } }

/** A project of its own, its first seat, and a successor the test may commit. */
export async function world(turns: readonly Turn[], { committed = true }: { committed?: boolean } = {}): Promise<World> {
  initializeStateCollections(stateFile(), []);
  const project = `takeover-project-${++sequence}`;
  const predecessor = await conversation(turns);
  const successor = await conversation([{ role: "user", text: "Mandate.", minute: 300 }]);
  designate(project, predecessor.id, `${FIRST_KEY}-${project}`);
  if (committed) designate(project, successor.id, keyOf(project), at(301));
  return { project, predecessor, successor };
}
export const keyOf = (project: string) => `${KEY}-${project}`;
export const activeSeat = (project: string) => orchestratorSeatFor(project).active;
export const writeBoard = (lanes: Pipeline[], tasks: BoardTask[] = []) => { savePipelines(lanes); saveTasks(tasks, path.join(process.env.LLV_STATE_DIR!, "tasks.json")); };

/** The whole path a seat's call takes: workspace fence, receipts, tool policy
    and the production bindings. `context.responseAuthority` is what the
    transport passes, so the last check before the answer leaves runs too. */
export function caller(conversationId: string | (() => string | null), overrides: Partial<ViewerMcpDomainDependencies> = {}) {
  const who = typeof conversationId === "string" ? () => conversationId : conversationId;
  // The fold over the caller below; production's reads this process's own ancestry.
  const dependencies = { ...productionDomainDependencies, callerAttribution: undefined, operatorLocale: () => "en" as const,
    attentionAuthority: () => {
      const id = who();
      return (id ? { kind: "worker", conversationId: id, role: "orchestrator" } : { kind: "unidentified" }) as AttentionCallerAuthority;
    }, ...overrides } as ViewerMcpDomainDependencies;
  const tools = withWorkspaceMcpFence(createMcpToolService(viewerMcpBindings(undefined, undefined, dependencies), new MemoryMcpReceiptStore(), viewerMcpToolPolicy(dependencies)), dependencies);
  return (tool: string, args: Record<string, unknown>, context: McpToolCallContext = {}): Promise<McpToolResult> =>
    tools.callTool(tool, args, { responseAuthority: { checks: [] }, ...context });
}
export const takeoverArgs = (project: string, extra: Record<string, unknown> = {}) => ({ project, designation: keyOf(project), takeover: true, ...extra });
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Sentences of varied invented words, so a size is not one repeated token. */
function prose(seed: number, chars: number): string {
  const words = ["harbour", "crane", "berth", "ledger", "signal", "tide", "cargo", "pilot", "anchor", "manifest", "review", "merge", "check", "branch", "failing", "reviewer", "before", "after", "because", "without", "second", "stage", "waits", "needs", "keeps", "moved"];
  let text = "", index = seed;
  while (text.length < chars) {
    index = (index * 31 + 7) % 100_003;
    text += `${words[index % words.length]}${index % 9 === 0 ? ". " : " "}`;
  }
  return text.slice(0, chars).trim();
}

/** The recorded shape of a busy seat's handover, in invented words: 24 open
    lanes with stage history, 14 orders, a standing note and 40 turns. The mix
    of turns and their lengths follows the measured first pages: people's
    words are few, wakes and the seat's statements carry the bytes, and three
    user rows pass the old reader's 4 000 characters. */
export async function largeBoard(): Promise<{ seat: World; livenessSources: ViewerMcpDomainDependencies["livenessSources"] }> {
  const operator = { kind: "operator" as const }, wake = { kind: "agent" as const, role: "seat-tick" }, worker = { kind: "agent" as const, role: "builder", project: "harbour", conversationId: "conversation_fixture_worker" };
  const turns = Array.from({ length: 40 }, (_, index): Turn => {
    if (index % 5 === 0) return { role: "user", minute: index * 5, via: index === 20 ? null : operator, text: prose(index + 1, index === 10 ? 4_600 : 220 + index * 12) };
    if (index % 5 === 2) return { role: "user", minute: index * 5, via: index % 3 === 0 ? worker : wake, text: prose(index + 1, index === 7 || index === 27 ? 5_200 : 1_500 + index * 20) };
    return { role: "assistant", minute: index * 5, text: prose(index + 1, 250 + (index * 137) % 1_300) };
  });
  const seat = await world(turns);
  const { project, predecessor } = seat;
  for (let index = 0; index < 14; index++) giveOrder(project, predecessor.id, { words: prose(index + 200, 70 + index * 8), quote: prose(index + 250, 90 + index * 14), question: prose(index + 300, 80), ...(index % 4 === 0 ? { comment: prose(index + 400, 120) } : {}), minute: 200 + index });
  const stages = ["design", "build", "review", "fix", "publish"];
  const lanes = Array.from({ length: 24 }, (_, index) => {
    const run = { roleId: null, engine: "claude" as const, model: "opus", effort: "high", access: "read-write" as const, promptScaffold: null };
    const row = buildPipeline({ id: `pipeline_${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`, task: prose(index + 500, 90), project, repoDir: "/srv/work/repo", srcPath: null, srcConversationId: null, now: at(index), state: "draft",
      stages: stages.map((id, position) => ({ id, kind: "run" as const, prompt: prose(index + position, 900), next: stages[position + 1] ?? null, effectiveRole: run })) });
    const state = index % 6 === 0 ? "needs_decision" as const : index % 6 === 1 ? "paused" as const : "running" as const;
    const reached = index % 5;
    row.runs = stages.map((stageId, position) => ({ stageId, attempts: Array.from({ length: position > reached ? 0 : position === reached ? 1 : 2 }, (_value, attempt) => ({
      n: attempt + 1, state: "passed" as const, effectiveRole: run, launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
      startedAt: at(index), completedAt: at(index + 5), input: prose(index, 400), activatedBy: null, output: prose(index + 1, 400), verdict: { status: "pass" as const }, error: null })) }));
    return Object.assign(row, { state, cursor: cursorAt(stages[index % 5]!, state === "running" ? "running" : "pending"), stateDetail: state === "running" ? null : prose(index + 600, 260),
      ...(state === "paused" ? { pausedState: "running" } : {}), ...(index % 8 === 0 ? { mergeHeldBy: "project seat" } : {}),
      workLinks: index % 2 ? [{ kind: "pr", repository: "acme/widgets", number: 900 + index, addedAt: at(index), addedBy: "agent" }] : [] }) as Pipeline;
  });
  writeBoard(lanes, Array.from({ length: 30 }, (_, index) => heldTask(project, `task_${String(index).padStart(8, "0")}`, index % 5 ? null : { note: prose(index + 700, 140) }, { text: prose(index + 800, 100) })));
  writeSeatTickSettings(project, { ...defaultSeatTickSettings(project), monitorPrompt: Array.from({ length: 18 }, (_, index) => prose(index + 900, 130)).join("\n"),
    reason: prose(990, 180), updatedAt: at(210) });
  // Sixty conversations of the board, twelve of them live, as agent_activity reads them.
  const files = Array.from({ length: 60 }, (_, index) => ({ path: path.join(SESSIONS, `worker-${index}.jsonl`), conversationId: `conversation_worker_${index}`, project, engine: "codex", title: prose(index + 1_000, 70),
    kind: "session", root: "codex-sessions", name: `worker-${index}`, fmt: "codex", parent: null, mtime: NOW / 1000 - index * 60, size: 1_024, activity: index < 12 ? "live" : "idle", proc: null, pid: null }));
  const livenessSources = () => ({ now: () => NOW, probe: { now: () => NOW, pidAlive: () => false, processIdentity: () => null }, registrySnapshot: () => ({ entries: {}, conversations: {} }), pipelines: () => [],
    listFiles: async () => files, describeTranscript: async () => null,
    transcriptEvidence: async (file: string) => ({ turn: Number(/worker-(\d+)/.exec(String(file))?.[1] ?? 99) < 12 ? "busy" : "idle", lastRecordTs: NOW - 60_000, providerProgressAt: null }) }) as never;
  return { seat, livenessSources };
}
