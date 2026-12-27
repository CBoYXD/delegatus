import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { defaultModelFor } from "@/lib/agent/models";
import { agentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { productionDomainDependencies, viewerMcpBindings, viewerMcpToolPolicy } from "@/lib/mcp/bindings";
import { runAsMcpHttpCaller } from "@/lib/mcp/callerContext";
import { createMcpToolService, createViewerMcpServer, MemoryMcpReceiptStore } from "@/lib/mcp/server";

import { beginDeputy, recordDeputyFork } from "./deputies";
import { HANDOFF_HEADING, HISTORY_HEADING } from "./handoffDigest";
import { executeOrchestratorRotation, executeOrchestratorSeatRequest, type SeatCommandDependencies } from "./seatCommand";
import { beginOrchestratorSeatIntent, completeOrchestratorSeatIntent, orchestratorSeatFor } from "./seats";
import * as seatText from "./seatText";

/**
 * A rotation hands the successor its notes as links, and only the successor may
 * page them. Nothing about the caller is stubbed here: each agent presents its
 * own spawn capability over the MCP protocol, and the production bindings
 * attribute it from the real registry and seat records, in a private state
 * directory.
 */

const PROJECT = "proj-a";
const AT = "2026-07-29T00:00:00.000Z";
type Engine = "claude" | "codex";

let sandbox = "";
let launches = 0;
const previous = new Map<string, string | undefined>();
const ENVIRONMENT = ["LLV_STATE_DIR", "LLV_ROOT_CONVERSATION_ID", "LLV_SPAWN_CAPABILITY"] as const;

beforeEach(() => {
  for (const name of ENVIRONMENT) previous.set(name, process.env[name]);
  for (const name of ENVIRONMENT) delete process.env[name];
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-text-succession-"));
  process.env.LLV_STATE_DIR = sandbox;
  closeAgentRegistryForTests();
  launches = 0;
});

afterEach(() => {
  closeAgentRegistryForTests();
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(sandbox, { recursive: true, force: true });
});

interface Agent {
  conversationId: string;
  capability: string;
  path: string;
}

/** Admit and settle a launch in the real registry, so the conversation has a
    generation and answers to its own spawn capability. */
function launch(engine: Engine): Agent {
  const ordinal = ++launches;
  const capability = String.fromCharCode("A".charCodeAt(0) + ordinal).repeat(43);
  const sessionId = `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
  const artifactPath = path.join(sandbox, `${sessionId}.jsonl`);
  const registry = agentRegistry();
  const begun = beginLegacySpawnFixture(registry, {
    engine, cwd: sandbox, role: "orchestrator", origin: { kind: "operator" },
    spawnCapabilityDigest: createHash("sha256").update(capability).digest("hex"),
  });
  if (begun.kind !== "created") throw new Error("fixture launch was not admitted");
  registry.completeSpawn(begun.receipt.launchId, {
    key: { engine, sessionId }, artifactPath, cwd: sandbox, accountId: null, status: "live",
    host: null, claimEpoch: 0, claimOwner: null, pendingAction: null,
  });
  return { conversationId: begun.receipt.conversationId, capability, path: artifactPath };
}

function seatDependencies(successor: Agent, engine: Engine, prompts: string[]): SeatCommandDependencies {
  return {
    resolveProject: project => ({ project, displayName: project }),
    spawn: async body => {
      prompts.push(String(body.prompt));
      return { status: 200, body: { ok: true, conversationId: successor.conversationId, path: successor.path } };
    },
    deliver: async () => ({ ok: true, outcome: "delivered" }),
    conversationTarget: conversationId => ({ kind: "eligible", conversationId, path: successor.path, cwd: sandbox, project: PROJECT, engine }),
    summarizeHandoffs: async () => ({ kind: "digest", text: `Decisions:\n- ${"рішення 🧭 ".repeat(60)}` }),
    launchSettlement: () => ({ kind: "unknown" }),
    stampRegistryIdentity: () => {},
    runtimeIdentity: () => ({ engine: null, model: null }),
    resolvedConversation: conversationId => ({ conversationId, path: successor.path, holdsTurns: true, cwd: sandbox }),
    now: () => AT,
  } as SeatCommandDependencies;
}

/** Multibyte notes several pages long. */
const NOTES = "  Read this first.\r\n## Next\n" + "🧭ї€ a ".repeat(3_000) + "end  \n";

async function seated(engine: Engine): Promise<Agent> {
  const incumbent = launch(engine);
  const answer = await executeOrchestratorSeatRequest({ project: PROJECT, cwd: sandbox, engine, model: defaultModelFor(engine), clientRequestId: "seed_0000001",
    mandate: "own the board" }, seatDependencies(incumbent, engine, []));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return incumbent;
}

/** Record a seat for a second project without a launch of its own. */
function designate(project: string, agent: Agent): void {
  beginOrchestratorSeatIntent({ project, mandate: "own the board", clientRequestId: `seed_${project}`, mode: "spawn", now: AT });
  completeOrchestratorSeatIntent({ project, clientRequestId: `seed_${project}`, conversationId: agent.conversationId, path: agent.path, now: AT });
  expect(orchestratorSeatFor(project).active?.conversationId).toBe(agent.conversationId);
}

/** Rotate under a core of a size that moves the predecessor instructions, the
    caller's notes and the earlier history to three linked pages. */
async function rotate(engine: Engine, clientRequestId = "rotate_0000001"): Promise<{ successor: Agent; links: string[] }> {
  const successor = launch(engine);
  const prompts: string[] = [];
  const core = "c".repeat(15_000);
  const answer = await executeOrchestratorRotation({
    project: PROJECT, cwd: sandbox, engine, model: defaultModelFor(engine), clientRequestId, handoffNotes: NOTES,
    mandate: `${core}\n\n${HISTORY_HEADING}\nan earlier digest`,
  }, seatDependencies(successor, engine, prompts));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  expect(orchestratorSeatFor(PROJECT).active?.conversationId).toBe(successor.conversationId);
  const handoff = prompts[0]!.slice(prompts[0]!.indexOf(HANDOFF_HEADING));
  return { successor, links: [...handoff.matchAll(/^full text: (.+)$/gm)].map(match => match[1]!) };
}

interface Answer {
  failed: boolean;
  payload: Record<string, unknown>;
  text: string;
}

/** One MCP session over the protocol, with the production dependency set.
    `read` runs as the HTTP caller presenting `agent`'s capability. */
async function session() {
  const service = createMcpToolService(viewerMcpBindings(), new MemoryMcpReceiptStore(),
    viewerMcpToolPolicy(productionDomainDependencies));
  const server = createViewerMcpServer(service);
  const client = new Client({ name: "seat-text-succession", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (seatTextPath: string, byteOffset: number, project: string): Promise<Answer> => {
    const result = await client.callTool({ name: "get_orchestrator", arguments: { project, seatTextPath, byteOffset } });
    return {
      failed: result.isError === true,
      payload: (result.structuredContent ?? {}) as Record<string, unknown>,
      text: JSON.stringify(result),
    };
  };
  return {
    read: (agent: Pick<Agent, "capability">, seatTextPath: string, byteOffset = 0, project = PROJECT) =>
      runAsMcpHttpCaller({ capability: agent.capability }, () => call(seatTextPath, byteOffset, project)),
    readAsStdio: (seatTextPath: string) => call(seatTextPath, 0, PROJECT),
    async close() { await client.close(); await server.close(); },
  };
}

type Session = Awaited<ReturnType<typeof session>>;

async function pages(mcp: Session, agent: Agent, file: string): Promise<{ text: string; offsets: number[] }> {
  let text = "";
  const offsets: number[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    offsets.push(offset);
    const page: Answer = await mcp.read(agent, file, offset);
    expect(page.failed, page.text).toBe(false);
    text += page.payload.text;
    offset = page.payload.nextByteOffset as number | null;
  }
  return { text, offsets };
}

function expectRefused(answer: Answer): void {
  expect(answer.failed, answer.text).toBe(true);
  expect(answer.payload).toMatchObject({ code: "seat_text_unavailable", retryable: false });
  expect(answer.text).not.toContain("Read this first.");
  expect(answer.text).not.toContain("an earlier digest");
}

describe("handoff pages after a rotation", () => {
  test.each<[Engine, Engine]>([["claude", "codex"], ["codex", "claude"], ["claude", "claude"], ["codex", "codex"]])(
    "the %s seat's %s successor reads all three linked pages through end of file", async (from, to) => {
      await seated(from);
      const { successor, links } = await rotate(to);
      expect(links).toHaveLength(3);
      const mcp = await session();
      try {
        let paged = 0;
        for (const file of links) {
          const read = await pages(mcp, successor, file);
          expect(Buffer.from(read.text)).toEqual(fs.readFileSync(file));
          paged = Math.max(paged, read.offsets.length);
        }
        expect(paged).toBeGreaterThan(2);
        expect(links.map(file => fs.readFileSync(file, "utf8"))).toContain(NOTES);
      } finally { await mcp.close(); }
    });

  /* A stdio server is one process per agent: the capability is inherited from
     the launch environment instead of arriving with the request. */
  test("a stdio successor reads its page and a stdio predecessor does not", async () => {
    const incumbent = await seated("claude");
    const { successor, links } = await rotate("codex");
    const mcp = await session();
    try {
      process.env.LLV_SPAWN_CAPABILITY = successor.capability;
      const page = await mcp.readAsStdio(links[0]!);
      expect(page.failed, page.text).toBe(false);
      expect(page.payload.text).toBeTruthy();
      process.env.LLV_SPAWN_CAPABILITY = incumbent.capability;
      expectRefused(await mcp.readAsStdio(links[0]!));
    } finally { await mcp.close(); }
  });

  test("the predecessor, another agent, a deputy and an unknown caller stay refused", async () => {
    const incumbent = await seated("claude");
    const { successor, links } = await rotate("codex");
    const bystander = launch("claude");
    const deputy = launch("codex");
    const seat = orchestratorSeatFor(PROJECT).active!;
    const asked = beginDeputy({ project: PROJECT, seatConversationId: successor.conversationId, seatEpoch: seat.seatEpoch,
      seatPath: seat.path, clientRequestId: "deputy_0000001", ask: { text: "look", images: 0, sender: null } });
    if (asked.kind !== "begun") throw new Error("fixture deputy was not admitted");
    recordDeputyFork(asked.deputy.askId, { deputyConversationId: deputy.conversationId, artifactPath: deputy.path, forkRecordCount: 1 });
    const mcp = await session();
    try {
      for (const file of links) {
        expect((await mcp.read(successor, file)).failed).toBe(false);
        for (const caller of [incumbent, bystander, deputy]) {
          expectRefused(await mcp.read(caller, file));
          expectRefused(await mcp.read(caller, file, 1));
        }
        const unknown = await mcp.read({ capability: "z".repeat(43) }, file);
        expect(unknown.failed).toBe(true);
        expect(unknown.text).not.toContain("Read this first.");
      }
      /* The deputy is the seat for every other purpose, so this is the fence
         that separates them and not a caller nobody could attribute. */
      const attributed = (agent: Agent) => runAsMcpHttpCaller({ capability: agent.capability },
        async () => productionDomainDependencies.callerAttribution!());
      expect(await attributed(deputy)).toMatchObject({ kind: "manager", conversationId: successor.conversationId, via: { deputy: deputy.conversationId } });
      expect(await attributed(successor)).toEqual({ kind: "manager", conversationId: successor.conversationId, role: expect.any(String) });
      expect((await attributed(incumbent)).kind).toBe("agent");
      /* The operator's own root session is the gateway, not this seat. */
      process.env.LLV_ROOT_CONVERSATION_ID = bystander.conversationId;
      expect((await attributed(bystander)).kind).toBe("gateway");
      expectRefused(await mcp.read(bystander, links[0]!));
    } finally { await mcp.close(); }
  });

  test("an earlier successor loses the pages at the next rotation", async () => {
    await seated("claude");
    const first = await rotate("codex");
    const second = await rotate("claude", "rotate_0000002");
    const mcp = await session();
    try {
      for (const file of first.links) expectRefused(await mcp.read(first.successor, file));
      for (const file of second.links) expect((await mcp.read(second.successor, file)).failed).toBe(false);
    } finally { await mcp.close(); }
  });

  /* Two projects claiming one conversation is conflicting evidence, so it holds
     no seat authority anywhere although each record still names it. */
  test("a successor another project also claims is refused", async () => {
    await seated("claude");
    const { successor, links } = await rotate("codex");
    designate("proj-b", successor);
    const mcp = await session();
    try {
      for (const file of links) expectRefused(await mcp.read(successor, file));
    } finally { await mcp.close(); }
  });

  test("the successor is refused outside its project, its links and their offsets", async () => {
    await seated("claude");
    const { successor, links } = await rotate("codex");
    const [file] = links;
    const size = fs.statSync(file!).size;
    const notes = links.find(link => fs.readFileSync(link, "utf8") === NOTES)!;
    const midCharacter = Buffer.from(NOTES).indexOf(Buffer.from("🧭")) + 1;
    const neighbour = launch("claude");
    designate("proj-b", neighbour);
    const foreign = await seatText.saveSeatText("proj-b", NOTES);
    const mcp = await session();
    try {
      expectRefused(await mcp.read(successor, foreign));
      expectRefused(await mcp.read(successor, foreign, 0, "proj-b"));
      expect((await mcp.read(neighbour, foreign, 0, "proj-b")).failed).toBe(false);
      expectRefused(await mcp.read(neighbour, file!));
      expectRefused(await mcp.read(neighbour, file!, 0, "proj-b"));
      expectRefused(await mcp.read(successor, `${path.dirname(file!)}/../seat-text/${path.basename(file!)}`));
      expectRefused(await mcp.read(successor, path.join(sandbox, "state.sqlite")));
      expectRefused(await mcp.read(successor, file!, size));
      expectRefused(await mcp.read(successor, notes, midCharacter));
      expect((await mcp.read(successor, file!, -1)).failed).toBe(true);
    } finally { await mcp.close(); }
  });

  test.each([
    ["a rotation", async () => { await rotate("claude", "rotate_0000002"); }],
    ["the same conversation being designated again", async (successor: Agent) => {
      const before = orchestratorSeatFor(PROJECT).active!.seatEpoch;
      beginOrchestratorSeatIntent({ project: PROJECT, mandate: "own the board", clientRequestId: "again_0000001",
        mode: "existing", conversationId: successor.conversationId, now: AT });
      completeOrchestratorSeatIntent({ project: PROJECT, clientRequestId: "again_0000001",
        conversationId: successor.conversationId, path: successor.path, now: AT });
      expect(orchestratorSeatFor(PROJECT).active).toMatchObject({ conversationId: successor.conversationId });
      expect(orchestratorSeatFor(PROJECT).active!.seatEpoch).toBeGreaterThan(before);
    }],
  ])("%s that lands while a page is being read withholds it", async (_change, change) => {
    await seated("claude");
    const { successor, links } = await rotate("codex");
    const read = seatText.readSeatText;
    const reading = spyOn(seatText, "readSeatText").mockImplementation(async (...args) => {
      const page = await read(...args);
      expect(page).not.toBeNull();
      await change(successor);
      return page;
    });
    const mcp = await session();
    try {
      expectRefused(await mcp.read(successor, links[0]!));
      expect(reading).toHaveBeenCalledTimes(1);
    } finally {
      reading.mockRestore();
      await mcp.close();
    }
  });
});
