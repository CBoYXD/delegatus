/* #5490: a replaced orchestrator changes nothing over HTTP either. Every request
   crosses the proxy, as it does in the serving Viewer, and then the real route;
   identities are capabilities the real registry issued. Only the launch and the
   host control are stubs, so what they count is what the fence let through. */
import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-revoked-seat-http-"));
const previous = { ...process.env };
Object.assign(process.env, { LLV_STATE_DIR: path.join(root, "state"), XDG_CONFIG_HOME: path.join(root, "config"),
  LLV_SPAWN_TRANSPORT: "structured", LLV_STRUCTURED_HOSTS: "1", LLV_RUNTIME_EVENTS: "1", NEXT_PUBLIC_RUNTIME_UI: "1", LLV_RUNTIME_HOST_SOCKET: path.join(root, "runtime.sock") });
delete process.env.LLV_TOKEN;
delete process.env.LLV_SPAWN_CAPABILITY;

const { AgentRegistry, setAgentRegistryForTests } = await import("@/lib/agent/registry");
const { installSpawnCapabilityResolver, internalServiceHeaders } = await import("@/lib/agent/callerClaims");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
const { productionSpawnCommandDependencies } = await import("@/lib/agent/spawnCommand");
const { installSeatWriteJudge } = await import("@/lib/orchestrator/seatMutationGate");
const { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } = await import("@/lib/orchestrator/seats");
const { setSeatCommandDependenciesForTests } = await import("@/lib/orchestrator/seatCommand");
const { installSpawnCapabilityResolverAtStartup } = await import("@/lib/viewerInstrumentation");
const { loadTasks } = await import("@/lib/tasks/store");
const { setConversationHostDependenciesForTests } = await import("@/app/api/conversation-host/dependencies");
const { proxy } = await import("@/proxy");
const routes: Record<string, (request: NextRequest, context: never) => Response | Promise<Response>> = {
  "POST /api/tasks": (await import("@/app/api/tasks/route")).POST,
  "PATCH /api/tasks/[id]": (await import("@/app/api/tasks/[id]/route")).PATCH as never,
  "POST /api/orchestrator/rotate": (await import("@/app/api/orchestrator/rotate/route")).POST,
  "POST /api/spawn": (await import("@/app/api/spawn/route")).POST as never,
  "POST /api/conversation-host": (await import("@/app/api/conversation-host/route")).POST as never,
  "POST /api/tmux": (await import("@/app/api/tmux/route")).POST as never,
};

const PROJECT = "fixture-revoked-http";
const AT = "2026-12-23T12:00:00.000Z";
const productionSpawn = { ...productionSpawnCommandDependencies };
let registry: InstanceType<typeof AgentRegistry>;
let effects: string[] = [];
let sequence = 0;

function agent(name: string) {
  const spawn = registry.beginSpawnRequest({ engine: "claude", cwd: root, explicitProject: PROJECT, launchProfile: { cwd: root, title: `${name} fixture seat`, role: "worker" } });
  if (spawn.kind !== "created") throw new Error("fixture spawn was not created");
  const { launchId, conversationId } = spawn.receipt;
  registry.completeSpawn(launchId, { key: { engine: "claude", sessionId: conversationId.slice("conversation_".length) }, artifactPath: path.join(root, `${conversationId}.jsonl`),
    cwd: root, accountId: null, status: "starting", host: null, claimEpoch: 0, claimOwner: null, pendingAction: "spawn" });
  return { id: conversationId as string, capability: registry.rotateSpawnCapabilityForReceipt(launchId) };
}
function designate(id: string, key: string) {
  beginOrchestratorSeatIntent({ project: PROJECT, mandate: "Own the fixture board.", clientRequestId: key, mode: "existing", conversationId: id, now: AT });
  completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: key, conversationId: id, path: null, now: AT });
}
let retired: ReturnType<typeof agent>;
let active: ReturnType<typeof agent>;

beforeEach(async () => {
  registry?.close();
  process.env.LLV_STATE_DIR = path.join(root, `state-${++sequence}`);
  registry = new AgentRegistry(path.join(process.env.LLV_STATE_DIR, "registry.json"));
  setAgentRegistryForTests(registry);
  // The wiring a serving Viewer installs, not a copy of it.
  await installSpawnCapabilityResolverAtStartup();
  effects = [];
  retired = agent("retired"); active = agent("active");
  designate(retired.id, "seat-retired-http");
  designate(active.id, "rotation-that-replaced-http");
  setConversationHostDependenciesForTests({ applyConversationAction: (async () => { effects.push("action"); return { status: 200, body: { ok: true } }; }) as never, recordOperatorRequest: () => null });
  setSeatCommandDependenciesForTests({
    resolveProject: project => ({ project, displayName: project }),
    spawn: async () => { effects.push("rotation"); return { status: 200, body: { ok: true, conversationId: agent("successor").id, path: path.join(root, "successor.jsonl") } }; },
    deliver: async () => ({ ok: true, outcome: "delivered" }),
    conversationTarget: conversationId => ({ kind: "eligible", conversationId, path: path.join(root, "seat.jsonl"), cwd: root, project: PROJECT, engine: "claude" }),
    summarizeHandoffs: async () => ({ kind: "fallback", reason: "unavailable" }), launchSettlement: () => ({ kind: "unknown" }), stampRegistryIdentity: () => {},
    runtimeIdentity: () => ({ engine: null, model: null }), resolvedConversation: conversationId => ({ conversationId, path: path.join(root, "seat.jsonl"), holdsTurns: true, cwd: root }), now: () => AT,
  });
  const account = { engine: "claude" as const, accountId: "fixture-account", kind: "managed" as const, home: path.join(root, "account"), transcriptRoot: path.join(root, "projects"), env: { NODE_ENV: "test" as const } };
  Object.assign(productionSpawnCommandDependencies, { registry: () => registry, engineReadiness: () => "connected", assertStructuredRuntime: () => {}, runtimeHostClient: () => ({}),
    resolveHealthySpawnAccount: async () => account, resolveSpawnAccount: () => account, defer: (work: () => Promise<void>) => { void work(); }, storeImages: () => [], publishFilesRevision: async () => {},
    spawnStructuredConversation: async (input: Parameters<typeof productionSpawn.spawnStructuredConversation>[0]) => { effects.push("spawn");
      return { ok: true, target: null, path: null, launchId: input.receipt.launchId, conversationId: input.receipt.conversationId, launched: true, retrySafe: false, initialMessage: "delivered", state: "settled" }; } });
});
afterAll(() => {
  setSeatCommandDependenciesForTests(null); setConversationHostDependenciesForTests(null); installSeatWriteJudge(null); installSpawnCapabilityResolver(null);
  Object.assign(productionSpawnCommandDependencies, productionSpawn);
  registry.close(); setAgentRegistryForTests(null);
  for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
  Object.assign(process.env, previous);
  fs.rmSync(root, { recursive: true, force: true });
});

type Call = { method: string; path: string; body: Record<string, unknown>; route?: string; id?: string };
/** One request as the Viewer serves it: the proxy's answer, or the route's. */
async function send(call: Call, capability: string | null, options: { proxied?: boolean; headers?: Record<string, string> } = {}) {
  const request = () => new NextRequest(`http://127.0.0.1:8898${call.path}`, { method: call.method, body: JSON.stringify(call.body),
    headers: { host: "127.0.0.1:8898", "content-type": "application/json", ...(capability ? { [VIEWER_SPAWN_CAPABILITY_HEADER]: capability } : {}), ...options.headers } });
  if (options.proxied !== false) {
    const gate = proxy(request());
    if (gate.headers.get("x-middleware-next") !== "1") return { status: gate.status, body: await gate.json() as Record<string, unknown>, by: "proxy" };
  }
  const handler = routes[`${call.method} ${call.route ?? call.path}`];
  if (!handler) return { status: 200, body: {} as Record<string, unknown>, by: "next" };
  const response = await handler(request(), { params: Promise.resolve({ id: call.id }) } as never);
  return { status: response.status, body: await response.json() as Record<string, unknown>, by: "route" };
}
const newTask = (key: string): Call => ({ method: "POST", path: "/api/tasks", body: { clientRequestId: key, project: PROJECT, text: "Перевірка дошки", placement: "unplaced" } });
const rotation = (key: string): Call => ({ method: "POST", path: "/api/orchestrator/rotate", body: { project: PROJECT, clientRequestId: key } });
const spawnCall = (): Call => ({ method: "POST", path: "/api/spawn", body: { engine: "claude", model: "opus", effort: "high", cwd: root, prompt: "Check the fixture.", title: "Fixture helper launch", role: "builder", clientAttemptId: "spawn-over-http-1" } });
const actionCall = (route = "/api/conversation-host"): Call => ({ method: "POST", path: route, body: { action: "interrupt", conversationId: active.id } });
const world = () => ({ tasks: loadTasks(), seat: orchestratorSeatFor(PROJECT), effects: [...effects], receipts: Object.keys(registry.readOnlySnapshot().receipts).length });

/* Behind the proxy and at the handler alone: neither is the only thing in the way. */
test.each([["through the proxy", true], ["at the route itself", false]] as const)("a retired seat's authenticated mutations change nothing %s", async (_name, proxied) => {
  const seeded = await send(newTask("seeded-by-active"), active.capability);
  const taskId = (seeded.body.task as { id: string }).id;
  const before = world();
  for (const call of [newTask("late-task"), { method: "PATCH", path: `/api/tasks/${taskId}`, route: "/api/tasks/[id]", id: taskId, body: { status: "done" } }, rotation("late-rotation-http"), spawnCall(), actionCall(), actionCall("/api/tmux")]) {
    const answer = await send(call, retired.capability, { proxied });
    expect({ path: call.path, ...answer }).toMatchObject({ path: call.path, status: 403, body: { code: "orchestrator_seat_revoked", retryable: false, admission: "refused" } });
    expect(String(answer.body.error)).toContain(`current successor: ${active.id}`);
  }
  expect(world()).toEqual(before);
});

test("the active seat and the operator make the same requests and they take effect", async () => {
  for (const [key, capability] of [["active-task", active.capability], ["operator-task", null]] as const) {
    const answer = await send(newTask(key), capability);
    expect({ key, ...answer }).toMatchObject({ key, status: 200, by: "route" });
    expect(loadTasks().map(task => task.id)).toContain((answer.body.task as { id: string }).id);
  }
  const interrupted = await send(actionCall(), active.capability);
  expect({ interrupted, effects }).toMatchObject({ interrupted: { by: "route" }, effects: ["action"] });
  const spawned = await send(spawnCall(), active.capability);
  expect({ spawned, effects }).toMatchObject({ spawned: { status: 202, by: "route" }, effects: ["action", "spawn"] });
  const rotated = await send(rotation("active-rotation-http"), active.capability);
  expect({ rotated, effects }).toMatchObject({ rotated: { status: 200 }, effects: ["action", "spawn", "rotation"] });
  expect(orchestratorSeatFor(PROJECT).active?.predecessorConversationId).toBe(active.id);
});

test("routes with no wrapper of their own are fenced at the proxy, and reads stay open", async () => {
  for (const [method, route] of [["PUT", "/api/roles"], ["POST", "/api/account-project-bindings"], ["PATCH", "/api/monitor/seat-tick/settings"], ["POST", "/api/flows"], ["DELETE", "/api/workflows/any"], ["POST", "/api/a-route-added-later"]] as const) {
    expect({ route, ...await send({ method, path: route, body: {} }, retired.capability) }).toMatchObject({ route, by: "proxy", status: 403, body: { code: "orchestrator_seat_revoked" } });
    expect({ route, ...await send({ method, path: route, body: {} }, active.capability) }).toMatchObject({ route, by: "next" });
  }
  for (const route of ["/api/mcp", "/api/search/memory", "/api/memory/inject", "/api/orchestrator/message", "/api/attention/needs-you"]) {
    expect({ route, ...await send({ method: "POST", path: route, body: {} }, retired.capability) }).toMatchObject({ route, by: "next" });
  }
  expect(proxy(new NextRequest("http://127.0.0.1:8898/api/tasks", { headers: { host: "127.0.0.1:8898", [VIEWER_SPAWN_CAPABILITY_HEADER]: retired.capability } })).headers.get("x-middleware-next")).toBe("1");
});

test("a retired seat may repeat the rotation that replaced it, which starts nothing", async () => {
  const before = world();
  const replay = await send(rotation("rotation-that-replaced-http"), retired.capability);
  expect(replay).toMatchObject({ status: 200, by: "route" });
  expect(world()).toEqual(before);
  const closing = { ...rotation("rotation-that-replaced-http") };
  closing.body = { ...closing.body, closeStuckIntent: { clientRequestId: "x", seatEpoch: 1, reason: "late" } };
  expect(await send(closing, retired.capability)).toMatchObject({ status: 403, body: { code: "orchestrator_seat_revoked" } });
});

test("an unreadable seat record holds an agent's HTTP write as retryable, not the operator's, and recovers", async () => {
  const standing = process.env.LLV_STATE_DIR!;
  const unreadable = path.join(root, `unreadable-${sequence}`);
  fs.mkdirSync(unreadable, { recursive: true });
  fs.writeFileSync(path.join(unreadable, "orchestrator-seats.json"), "{");
  process.env.LLV_STATE_DIR = unreadable;
  try {
    for (const proxied of [true, false]) {
      expect(await send(newTask("while-unreadable"), active.capability, { proxied })).toMatchObject({ status: 503, body: { code: "orchestrator_seat_authority_unavailable", retryable: true, admission: "refused" } });
      expect(await send(rotation("while-unreadable-http"), active.capability, { proxied })).toMatchObject({ status: 503, body: { code: "orchestrator_seat_authority_unavailable" } });
    }
    expect((await send(actionCall(), null)).status).toBeLessThan(300);
  } finally { process.env.LLV_STATE_DIR = standing; }
  expect(effects).toEqual(["action"]);
  expect((await send(newTask("while-unreadable"), active.capability)).status).toBeLessThan(300);
  expect((await send(newTask("still-retired"), retired.capability)).status).toBe(403);
});

test("a Viewer that has not installed the judge holds a known agent's write, and the MCP server's own request passes", async () => {
  installSeatWriteJudge(null);
  expect(await send({ method: "PUT", path: "/api/roles", body: {} }, active.capability)).toMatchObject({ by: "proxy", status: 503, body: { retryable: true } });
  expect(await send({ method: "PUT", path: "/api/roles", body: {} }, null)).toMatchObject({ by: "next" });
  await installSpawnCapabilityResolverAtStartup();
  // Its tool policy asked the same question with the call's arguments in hand.
  expect(await send({ method: "POST", path: "/api/prototype-reviews", body: {} }, retired.capability, { headers: internalServiceHeaders("mcp") })).toMatchObject({ by: "next" });
  expect(await send({ method: "POST", path: "/api/prototype-reviews", body: {} }, retired.capability, { headers: { "x-llv-internal-service": `mcp.${"0".repeat(64)}` } })).toMatchObject({ by: "proxy", status: 403 });
});
