import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { SeatCommandDependencies } from "@/lib/orchestrator/seatCommand";
import type { TakeoverRead } from "./seatTakeover";
import { activeSeat, at, begin, bytes, caller, cleanup, conversation, cursorAt, designate, FIRST_KEY, giveOrder, heldTask, KEY, keyOf, lane, NOW, stateFile, strikeOrder, takeoverArgs, largeBoard, world, writeBoard, writeTranscript, type Turn, type World } from "./seatTakeover.fixture";

/* get_orchestrator takeover:true (docs/design/seat-takeover-read.md). The first
   half is who may read it; the second is what it holds. */
const { failOrchestratorSeatIntent } = await import("@/lib/orchestrator/seats");
const { damageStoredSeatRecord } = await import("@/lib/orchestrator/seatStoreFixture");
const { persistProjectAliases } = await import("@/lib/projects/aliases");
const { viewerReadTools, productionDomainDependencies, openPinnedTranscript } = await import("./bindings");
const { SEAT_TAKEOVER_CAP_BYTES, SEAT_TAKEOVER_TARGET_BYTES } = await import("./seatTakeover");
const { agentRegistry } = await import("@/lib/agent/registry");
const { appendBridgeReports } = await import("@/lib/bridge/store");
const { autonomyMandate } = await import("@/lib/monitor/autonomy");
const { ensureLegatusProject } = await import("@/lib/orchestrator/legatusSeat");
const { changeSeatTickSettings, defaultSeatTickSettings, readSeatTickSettings, writeSeatTickSettings } = await import("@/lib/monitor/seatTickSettings");
const { writeSeatTickState } = await import("@/lib/monitor/seatTickState");
const { emptySeatTickState } = await import("@/lib/monitor/types");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createViewerMcpServer } = await import("./server");
const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
const { resetTeamStoreForTests, teamStore } = await import("@/lib/team/store");
const { createWorkspace, placeProject } = await import("@/lib/team/workspaces");
const { splitMandate } = await import("@/lib/orchestrator/handoffDigest");
const { executeOrchestratorRotation, productionSeatCommandDependencies } = await import("@/lib/orchestrator/seatCommand");
const { recordSendFailureNotice } = await import("@/lib/runtime/sendFailureNotice");

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());
afterAll(cleanup);

const HARBOUR_ORDER = "Ship the harbour release only after the second signature.";
const TURNS: Turn[] = [
  { role: "user", text: HARBOUR_ORDER, minute: 10, via: { kind: "operator" } },
  { role: "assistant", text: "I promised the harbour report by noon.", minute: 11 },
];
const envelope = { toolName: "get_orchestrator" as const, clientRequestId: null, replayed: false };
const plain = (answer: unknown) => answer as Record<string, unknown>;
const refused = { ok: false, code: "seat_takeover_refused", retryable: false };
const withheld = (answer: unknown) => {
  expect(JSON.stringify(answer)).not.toContain("harbour");
  for (const field of ["authority", "sections", "takeover"]) expect(answer).not.toHaveProperty(field);
};

test("a designation that is not committed answers with its state and recheck time alone", async () => {
  const { project, predecessor, successor } = await world(TURNS, { committed: false });
  giveOrder(project, predecessor.id, { words: "Never merge the harbour lane.", minute: 5 });
  const read = caller(successor.id);
  setSystemTime(new Date(at(301)));
  begin(project, successor.id, keyOf(project), at(301));
  const pending = await read("get_orchestrator", takeoverArgs(project));
  expect(plain(pending)).toEqual({ ...envelope, ok: true, designation: { state: "pending", recheckAfterSeconds: 60, giveUpAt: at(316) } });
  setSystemTime(new Date(at(400)));
  expect(plain(await read("get_orchestrator", takeoverArgs(project)))).toEqual({ ...envelope, ok: true, designation: { state: "late" } });
  failOrchestratorSeatIntent(project, keyOf(project), "the harbour launch failed", at(401));
  // The reason stays out: it is the seat record's own text.
  expect(plain(await read("get_orchestrator", takeoverArgs(project)))).toEqual({ ...envelope, ok: true, designation: { state: "abandoned" } });
  expect(plain(await read("get_orchestrator", takeoverArgs(project, { designation: "req_nobody_used_this" })))).toEqual({ ...envelope, ok: true, designation: { state: "abandoned" } });
});

test("a pending designation answers only the conversation it was opened for", async () => {
  const { project, predecessor, successor } = await world(TURNS, { committed: false });
  const other = await conversation(TURNS);
  begin(project, successor.id, keyOf(project), at(301));
  for (const id of [predecessor.id, other.id]) expect(await caller(id)("get_orchestrator", takeoverArgs(project))).toMatchObject(refused);
});

test("only the committed successor, calling for itself, gets the answer", async () => {
  const { project, predecessor, successor } = await world(TURNS);
  const own = await caller(successor.id)("get_orchestrator", takeoverArgs(project));
  expect(own).toMatchObject({ ok: true, designation: { state: "committed" }, takeover: { version: 1 } });
  expect(JSON.stringify(own)).toContain(HARBOUR_ORDER);

  const stranger = await conversation(TURNS);
  const foreign = await world(TURNS);
  for (const id of [stranger.id, foreign.successor.id]) {
    const answer = await caller(id)("get_orchestrator", takeoverArgs(project));
    expect(answer).toMatchObject({ ok: false, retryable: false });
    withheld(answer);
  }
  // The seat it replaced holds a revoked designation, whichever key it brings.
  for (const designation of [keyOf(project), `${FIRST_KEY}-${project}`]) {
    const answer = await caller(predecessor.id)("get_orchestrator", takeoverArgs(project, { designation }));
    expect(answer).toMatchObject({ ok: false, code: "orchestrator_seat_revoked", retryable: false });
    withheld(answer);
  }
  // Nobody, the operator's own session, and a deputy speaking for the seat.
  for (const overrides of [
    { attentionAuthority: () => ({ kind: "unidentified" }) },
    { attentionAuthority: () => ({ kind: "root", conversationId: null }) },
    { callerAttribution: () => ({ kind: "manager", conversationId: successor.id, role: "orchestrator", via: { deputy: stranger.id } }) },
  ]) {
    const answer = await caller(successor.id, overrides as never)("get_orchestrator", takeoverArgs(project));
    expect(answer).toMatchObject({ ok: false, retryable: false });
    withheld(answer);
  }
});

test("a key of another project and a foreign project name are refused", async () => {
  const here = await world(TURNS), there = await world(TURNS);
  const read = caller(here.successor.id);
  for (const args of [takeoverArgs(there.project), takeoverArgs(there.project, { designation: keyOf(here.project) }), takeoverArgs(here.project, { designation: keyOf(there.project) })]) {
    const answer = await read("get_orchestrator", args);
    expect(answer).toMatchObject({ ok: false, retryable: false });
    withheld(answer);
  }
});

test("an alias answers for the project it names now, and never carries the seat to another one", async () => {
  const here = await world(TURNS), there = await world(TURNS);
  const alias = `former-${here.project}`;
  expect(persistProjectAliases([{ source: alias, target: here.project, displayName: "Former board" }])).toBe(true);
  const read = caller(here.successor.id);
  expect(await read("get_orchestrator", takeoverArgs(here.project, { project: alias }))).toMatchObject({ ok: true, project: here.project });
  const foreignAlias = `former-${there.project}`;
  expect(persistProjectAliases([{ source: foreignAlias, target: there.project, displayName: "Other board" }])).toBe(true);
  const answer = await read("get_orchestrator", takeoverArgs(here.project, { project: foreignAlias }));
  expect(answer).toMatchObject({ ok: false, retryable: false });
  withheld(answer);
});

test("the mode takes the designation key, the literal true and nothing else", async () => {
  const { project, successor } = await world(TURNS);
  const read = caller(successor.id);
  const invalid = [{ project, takeover: true }, ...[false, "true", 1, null, {}].map(takeover => takeoverArgs(project, { takeover })),
    ...[{ full: true }, { full: false }, { seatTextPath: "/anywhere.txt" }, { byteOffset: 0 }, { predecessor: successor.id }, { conversationId: successor.id }, { path: "/anywhere" }, { authority: { kind: "root" } }]
      .map(extra => takeoverArgs(project, extra)),
    takeoverArgs(project, { designation: "  " }), takeoverArgs(project, { designation: 7 })];
  for (const args of invalid) {
    const answer = await read("get_orchestrator", args as Record<string, unknown>);
    expect(answer).toMatchObject({ ok: false, code: "seat_takeover_invalid", retryable: false });
    withheld(answer);
  }
  // A hook proof nobody issued is refused before the call reaches the binding.
  withheld(await read("get_orchestrator", takeoverArgs(project, { nativeCallerProof: "forged" })));
});

test("a request key is no receipt: after the seat is replaced the same key is refused", async () => {
  const { project, successor } = await world(TURNS);
  const read = caller(successor.id);
  const args = takeoverArgs(project, { clientRequestId: "takeover-same-key" });
  expect(await read("get_orchestrator", args)).toMatchObject({ ok: true, replayed: false, takeover: { version: 1 } });
  const next = await conversation(TURNS);
  designate(project, next.id, `${KEY}-third-${project}`, at(302));
  const answer = await read("get_orchestrator", args);
  expect(answer).toMatchObject({ ok: false, code: "orchestrator_seat_revoked" });
  withheld(answer);
});

test("a seat replaced while the answer is being read is refused, at each wait", async () => {
  for (const source of ["stops", "handoff"] as const) {
    const { project, successor } = await world(TURNS);
    const next = await conversation(TURNS);
    let rotated = 0;
    const rotate = () => { if (!rotated++) designate(project, next.id, `${KEY}-mid-${project}`, at(302)); };
    const answer = await caller(successor.id, source === "stops"
      ? { taskSelectionSource: () => { rotate(); return productionDomainDependencies.taskSelectionSource!(); } }
      : { pinnedTranscript: (file: string) => { rotate(); return openPinnedTranscript(file); } },
    )("get_orchestrator", takeoverArgs(project));
    expect(rotated).toBeGreaterThan(0);
    expect(activeSeat(project)?.conversationId).toBe(next.id);
    expect(answer).toMatchObject({ ok: false, retryable: false });
    withheld(answer);
  }
});

test("a seat replaced after the binding answered is refused at the transport's last check", async () => {
  const { project, successor } = await world(TURNS);
  const next = await conversation(TURNS);
  const authority = { checks: [] as Array<() => void> };
  expect(await caller(successor.id)("get_orchestrator", takeoverArgs(project), { responseAuthority: authority })).toMatchObject({ ok: true });
  for (const check of authority.checks) check();
  designate(project, next.id, `${KEY}-late-${project}`, at(302));
  expect(() => { for (const check of authority.checks) check(); }).toThrow();
});

test("an unreadable seat record gives nothing away", async () => {
  const { project, successor } = await world(TURNS);
  damageStoredSeatRecord();
  try {
    const answer = await caller(successor.id)("get_orchestrator", takeoverArgs(project));
    withheld(answer);
    if (answer.ok) expect(plain(answer)).toEqual({ ...envelope, ok: true, designation: { state: "unknown", recheckAfterSeconds: 60 } });
  } finally { damageStoredSeatRecord(1); }
});

test("a member's seat reads its workspace's project and loses it with the project, also between the reads", async () => {
  const seat = await world(TURNS);
  const { project, successor } = seat;
  const store = teamStore();
  try {
    const person = (id: string, role: "owner" | "member") => { const row = { id, name: id, role, status: "active" as const, color: "teal" as const, telegram: null, createdAt: at(0), createdBy: "claim", revokedAt: null }; store.insertMember(row); return row; };
    const owner = person("m_owner", "owner"), member = person("m_member", "member");
    const workspace = `w_${"a".repeat(32)}`;
    createWorkspace(store, owner, { id: workspace, name: "Alpha", projects: [project] });
    createWorkspace(store, owner, { id: `w_${"b".repeat(32)}`, name: "Beta", projects: [] });
    store.putWorkspaceMember(workspace, member.id, "member", owner.id, at(0));
    const lookup = (id: string) => ({ id, engine: "codex", continuityPaths: [], projectOwnership: { project }, generations: [{ path: `${id}.jsonl`,
      launchProfile: emptyLaunchProfile({ cwd: "/srv/work/repo", project, workspace: { memberId: member.id, workspaceId: workspace } }) }] }) as never;
    const reach = { workspaceConversation: lookup, workspaceProject: () => project };
    const own = await caller(successor.id, reach)("get_orchestrator", takeoverArgs(project));
    expect(own).toMatchObject({ ok: true, takeover: { version: 1 } });
    expect(JSON.stringify(own)).toContain(HARBOUR_ORDER);
    const move = () => placeProject(store, owner, project, `w_${"b".repeat(32)}`);
    const moved = await caller(successor.id, { ...reach, pinnedTranscript: (file: string) => { move(); return openPinnedTranscript(file); } })("get_orchestrator", takeoverArgs(project));
    expect(moved).toMatchObject({ ok: false });
    withheld(moved);
    const after = await caller(successor.id, reach)("get_orchestrator", takeoverArgs(project));
    expect(after).toMatchObject({ ok: false, code: "workspace_forbidden" });
    withheld(after);
  } finally { resetTeamStoreForTests(); fs.rmSync(path.join(process.env.LLV_STATE_DIR!, "team"), { recursive: true, force: true }); }
});

test("over MCP the schema takes only the literal true, and the answer arrives as one text block", async () => {
  const seat = await world(TURNS);
  const read = caller(seat.successor.id);
  const server = createViewerMcpServer({ callTool: (tool, args, context) => read(tool, args, context) });
  const client = new Client({ name: "seat-takeover", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const call = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: "get_orchestrator", arguments: args });
      return { failed: result.isError === true, text: (result.content as Array<{ text: string }>).map(block => block.text).join("") };
    };
    for (const takeover of [false, "true", 1]) {
      const answer = await call(takeoverArgs(seat.project, { takeover }));
      expect(answer.failed).toBe(true);
      expect(answer.text).not.toContain("harbour");
    }
    const answer = await call(takeoverArgs(seat.project));
    expect(answer.failed).toBe(false);
    expect(JSON.parse(answer.text)).toMatchObject({ designation: { state: "committed" }, takeover: { version: 1 } });
    expect(Buffer.byteLength(answer.text)).toBeLessThanOrEqual(SEAT_TAKEOVER_CAP_BYTES);
  } finally { await client.close(); await server.close(); }
});

test("voice and observer reads keep the ordinary answer and serve no takeover", async () => {
  const { project, successor } = await world(TURNS);
  const reads = viewerReadTools({ ...productionDomainDependencies, operatorLocale: () => "en", attentionAuthority: () => ({ kind: "worker", conversationId: successor.id, role: "orchestrator" }) } as never);
  const ordinary = await reads.get_orchestrator({ project });
  const asked = await reads.get_orchestrator({ project, takeover: true });
  expect(Object.keys(asked)).toEqual(Object.keys(ordinary));
  withheld({ ...asked, designation: undefined });
});


/* ── What the committed answer holds ───────────────────────────────────── */

type Section = Record<string, unknown> & { complete: boolean; reads?: TakeoverRead[] };
interface Answer { takeover: { version: number; coverage: string; incomplete: string[] }; sections: Record<"orders" | "stops" | "instructions" | "lanes" | "commitments" | "handoff", Section>; [key: string]: unknown }
type TurnRow = { at: string; until?: string; from: string | Record<string, number>; text?: string; leftOut?: number; chars?: number; readerCut?: true };
const take = async ({ project, successor }: World, overrides: Parameters<typeof caller>[1] = {}): Promise<Answer> => {
  const answer = await caller(successor.id, overrides)("get_orchestrator", takeoverArgs(project));
  if (!answer.ok) throw new Error(`${answer.code}: ${answer.error}`);
  expect(bytes(answer)).toBeLessThanOrEqual(SEAT_TAKEOVER_CAP_BYTES);
  // The indicator agrees with the sections, whatever the case.
  const sections = (answer as unknown as Answer).sections;
  const incomplete = Object.keys(sections).filter(name => sections[name as keyof typeof sections].complete !== true);
  expect((answer as unknown as Answer).takeover).toMatchObject({ version: 1, incomplete, coverage: incomplete.length ? "partial" : "complete" });
  return answer as unknown as Answer;
};
const turnsOf = (answer: Answer) => answer.sections.handoff.turns as TurnRow[];
/** Makes the read a section names, as the seat would. */
const follow = async (seat: World, read: TakeoverRead) => {
  const answer = await caller(seat.successor.id)(read.tool, { ...read.args, clientRequestId: `follow-${read.tool}-${JSON.stringify(read.args).length}` });
  if (!answer.ok) throw new Error(`${read.tool}: ${answer.error}`);
  return answer as unknown as Record<string, unknown>;
};
const operator = { kind: "operator" as const };
const wake = { kind: "agent" as const, role: "seat-tick" };
const GATEWAY = { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null };

test("one answer holds authority, limits, flags, orders, stops, instructions, lanes and the predecessor's own words", async () => {
  const seat = await world([
    { role: "user", text: "Keep the harbour lane small.", minute: 1, via: operator },
    { role: "user", text: "Wake: two lanes finished.", minute: 2, via: wake },
    { role: "assistant", text: "Next step: merge lane two after its review.", minute: 3 },
    { role: "user", text: "Typed straight into the terminal.", minute: 4 },
    { role: "user", text: "Actually, make the harbour lane big.", minute: 5, via: operator },
  ]);
  const { project, predecessor } = seat;
  const first = giveOrder(project, predecessor.id, { words: "Never deploy on a Friday.", comment: "The harbour closes early.", minute: 10 });
  const second = giveOrder(project, predecessor.id, { words: "Ask before spending money.", scope: "machine", minute: 20 });
  writeSeatTickSettings(project, { ...defaultSeatTickSettings(project), wakeIntervalMinutes: 30, reason: "Read the harbour chat first.\nWatch the crane lane.",
    instructionLines: [{ text: "Read the harbour chat first.", author: GATEWAY, at: at(1) },
      { text: "Watch the crane lane.", author: { kind: "manager", conversationId: predecessor.id, project, seatEpoch: 4 }, at: at(2) }],
    monitorPrompt: "Lane two waits for its second review.\nThen cut the release.", updatedAt: at(30) });
  writeSeatTickState(project, { ...emptySeatTickState(), reportsOwed: [{ key: "lane:two:done", label: "lane two finished", receivedAt: at(31) }] });
  writeBoard([
    lane(project, "pipeline_one"),
    lane(project, "pipeline_two", { state: "needs_decision", cursor: cursorAt("review", "pending"), stateDetail: "Which crane should it use?", mergeHeldBy: "operator",
      workLinks: [{ kind: "pr", repository: "acme/widgets", number: 41, addedAt: at(2), addedBy: "agent" }] }),
    lane(project, "pipeline_hidden", { hiddenAt: at(3) }),
    lane(project, "pipeline_closed", { state: "closed", cursor: null, closedAt: at(3) }),
    lane("another-project", "pipeline_foreign"),
  ], [heldTask(project, "task_held", { note: "Waits for the crane choice.", ref: "form-1" }), heldTask(project, "task_free", null),
    heldTask(project, "task_done", { note: "Settled long ago." }, { status: "done" }), heldTask("another-project", "task_foreign", { note: "Foreign hold." })]);
  appendBridgeReports([{ key: "status-1", class: "status", at: at(40), project, origin: { kind: "manager", conversationId: predecessor.id, role: "orchestrator" }, body: "Lane two goes out tomorrow." }]);

  const answer = await take(seat);
  expect(answer).toMatchObject({ project, designation: { state: "committed" }, takeover: { coverage: "complete", asOf: new Date(NOW).toISOString() },
    authority: { conversationId: activeSeat(project)!.conversationId, seatEpoch: activeSeat(project)!.seatEpoch, predecessorConversationId: predecessor.id },
    workers: { limit: 3, source: "default", running: 1 },
    flags: { mergeOnReview: false, bridgeReports: true, operatorLocale: "en", reportTelegram: null, release: { enabled: false, askBeforePublish: true } },
    tick: { enabled: true, wakeIntervalMinutes: 30, autoRotate: false, updatedAt: at(30) } });
  const { orders, stops, instructions, lanes, commitments, handoff } = answer.sections;
  expect(orders).toMatchObject({ count: 2, newestFirst: [{ id: second, scope: "machine", decision: "Ask before spending money.", givenAt: at(20) },
    { id: first, decision: "Never deploy on a Friday.", comment: "The harbour closes early." }], defaults: { scope: "project", givenBy: "operator", term: "changed" } });
  expect(stops).toMatchObject({ count: 1, items: [{ task: "task_held", kind: "operator", note: "Waits for the crane choice.", ref: "form-1", since: at(0) }] });
  expect(instructions).toMatchObject({ note: "Lane two waits for its second review.\nThen cut the release.",
    lines: [{ by: "operator", at: at(1), text: "Read the harbour chat first." }, { by: "seat epoch 4", at: at(2), text: "Watch the crane lane." }] });
  expect(lanes).toMatchObject({ open: 2, hiddenOpen: 1, byState: { running: 1, needs_decision: 1 } });
  expect((lanes.rows as Array<{ id: string }>).map(row => row.id).sort()).toEqual(["pipeline_one", "pipeline_two"]);
  expect((lanes.rows as Array<{ id: string }>).find(row => row.id === "pipeline_two")).toMatchObject({ state: "needs_decision", cursor: "review:pending",
    pr: expect.stringContaining("#41"), hold: "merge held by operator", detail: expect.stringContaining("Which crane should it use?") });
  expect(commitments).toMatchObject({ reportsOwed: [{ key: "lane:two:done", label: "lane two finished" }], lastReport: { class: "status", body: expect.stringContaining("Lane two goes out tomorrow.") }, uncertainSends: [] });
  expect(handoff).toMatchObject({ predecessor: { conversationId: predecessor.id, readable: true }, count: 5 });
  // Word for word, oldest first, each under the author its delivery proves.
  expect(turnsOf(answer)).toEqual([
    { at: at(1), from: "operator", text: "Keep the harbour lane small." },
    { at: at(2), from: "agent:seat-tick", text: "Wake: two lanes finished." },
    { at: at(3), from: "seat", text: "Next step: merge lane two after its review." },
    { at: at(4), from: "unproven", text: "Typed straight into the terminal." },
    { at: at(5), from: "operator", text: "Actually, make the harbour lane big." },
  ]);
  expect(JSON.stringify(answer)).not.toMatch(/pipeline_foreign|Foreign hold|Settled long ago/);
  expect(bytes(answer)).toBeLessThanOrEqual(SEAT_TAKEOVER_TARGET_BYTES);
  strikeOrder(second);
});

test("an active autonomy episode brings its rules, and an ended one the report it still owes", async () => {
  setSystemTime(new Date(at(240)));
  const seat = await world(TURNS);
  const setBy = { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null };
  const change = (enabled: boolean) => { const result = changeSeatTickSettings(seat.project, { autonomy: enabled ? { enabled: true, hours: 6 } : { enabled: false } }, { at: new Date().toISOString(), actor: setBy, instructionActor: setBy }); if (!result.ok) throw new Error(result.error); };
  change(true);
  const during = await take(seat);
  expect(during.tick).toMatchObject({ autonomyUntil: at(600) });
  const rules = autonomyMandate(readSeatTickSettings(seat.project).autonomy, Date.now()).join("\n").trim();
  expect(rules).not.toBe("");
  expect((during.sections.instructions.lines as Array<{ by: string; text: string }>).at(-1)).toMatchObject({ by: "operator", text: rules });
  change(false);
  const ended = await take(seat);
  expect(ended.tick).toMatchObject({ autonomyUntil: null });
  expect(ended.sections.commitments.reportsOwed).toEqual([expect.objectContaining({ key: expect.stringMatching(/^autonomy:/) })]);
});

test("the Legatus seat takes over through the same read", async () => {
  const project = ensureLegatusProject();
  const first = await conversation(TURNS), next = await conversation([]);
  designate(project, first.id, "req_legatus_first_01");
  designate(project, next.id, "req_legatus_next_002", at(301));
  const answer = await caller(next.id)("get_orchestrator", { project, designation: "req_legatus_next_002", takeover: true });
  expect(answer).toMatchObject({ ok: true, designation: { state: "committed" }, sections: { handoff: { complete: true, predecessor: { conversationId: first.id } } } });
});

test("a send whose arrival is unconfirmed is named with how to resend it", async () => {
  const seat = await world(TURNS);
  const target = await conversation([]);
  const delivery = agentRegistry().holdDelivery(target.id as `conversation_${string}`, "Start the crane lane.", "uncertain-1", "text", [], null,
    { operationId: "operation-uncertain-1", origin: { kind: "agent", role: "orchestrator", conversationId: seat.predecessor.id } });
  agentRegistry().recordDeliveryOutcome(delivery.id, "delivery-uncertain" as never);
  recordSendFailureNotice(agentRegistry(), "operation-uncertain-1", "uncertain", "confirmation unavailable");
  expect((await take(seat)).sections.commitments).toMatchObject({ complete: true,
    uncertainSends: [{ operationId: "operation-uncertain-1", to: target.id, resend: "verify-first", reason: "confirmation unavailable" }] });
});

test("a later order replaces the earlier one, even when it lands while the history is read", async () => {
  const seat = await world(TURNS);
  const { project, predecessor } = seat;
  const old = giveOrder(project, predecessor.id, { words: "Merge nothing this week.", minute: 10 });
  let given = "";
  const answer = await take(seat, { pinnedTranscript: file => {
    given ||= giveOrder(project, predecessor.id, { words: "Merge everything that is reviewed.", replaces: old, minute: 50 });
    return openPinnedTranscript(file);
  } });
  expect(given).not.toBe("");
  expect((answer.sections.orders.newestFirst as Array<{ id: string; decision: string }>).map(({ id, decision }) => ({ id, decision })))
    .toEqual([{ id: given, decision: "Merge everything that is reviewed." }]);
});

test("an order list that cannot be read is said to be unreadable and never shown as empty", async () => {
  const seat = await world(TURNS);
  giveOrder(seat.project, seat.predecessor.id, { words: "Never touch the harbour.", minute: 10 });
  const rename = (from: string, to: string) => { const db = new Database(stateFile()); try { db.exec(`ALTER TABLE ${from} RENAME TO ${to}`); } finally { db.close(); } };
  rename("operator_decision_revisions", "revisions_away");
  let answer: Answer;
  try { answer = await take(seat); } finally { rename("revisions_away", "operator_decision_revisions"); }
  expect(answer.takeover.incomplete).toEqual(["orders"]);
  const { orders } = answer.sections;
  expect(orders).toMatchObject({ complete: false, unreadable: true });
  for (const claim of ["count", "newestFirst", "items"]) expect(orders).not.toHaveProperty(claim);
  // The named read returns the list once it can be read again.
  expect(await follow(seat, orders.reads![0]!)).toMatchObject({ operatorOrders: [{ decision: "Never touch the harbour." }] });
});

test("an oversized history keeps people's words, stubs the rest and names the read that returns every stub", async () => {
  const seat = await world(Array.from({ length: 40 }, (_, index): Turn => index % 5 === 0
    ? { role: "user", text: `Instruction ${index}: ${"keep the crane idle. ".repeat(20)}`.trim(), minute: index, via: operator }
    : index % 5 === 1 ? { role: "user", text: `Wake ${index}: ${"lane event. ".repeat(200)}`.trim(), minute: index, via: wake }
      : { role: "assistant", text: `Statement ${index}: ${"the crane lane moved on. ".repeat(80)}`.trim(), minute: index }));
  const answer = await take(seat);
  expect(bytes(answer)).toBeLessThanOrEqual(SEAT_TAKEOVER_TARGET_BYTES);
  expect(answer.takeover.incomplete).toEqual(["handoff"]);
  const turns = turnsOf(answer), { handoff } = answer.sections;
  const told = turns.filter(turn => turn.text !== undefined), stubs = turns.filter(turn => turn.leftOut !== undefined);
  expect(told.length + stubs.reduce((sum, stub) => sum + stub.leftOut!, 0)).toBe(40);
  expect(turns.map(turn => turn.at)).toEqual(turns.map(turn => turn.at).sort());
  expect(told.filter(turn => turn.from === "operator").map(turn => turn.at)).toEqual([0, 5, 10, 15, 20, 25, 30, 35].map(at));
  // The newest statement survives where an older one does not.
  expect(told.at(-1)?.text).toStartWith("Statement 39");
  expect(handoff.leftOut).toBe(40 - told.length);
  for (const stub of stubs) expect(stub).not.toHaveProperty("text");
  // The named reads return every turn a stub stands for, whole.
  const records = (await Promise.all(handoff.reads!.map(read => follow(seat, read)))).flatMap(page => (page as { records: Array<{ ts: string; text: string; truncated?: boolean }> }).records);
  expect(records.some(record => record.truncated)).toBe(false);
  for (const stub of stubs) {
    const covered = records.filter(record => record.ts >= stub.at && record.ts <= (stub.until ?? stub.at));
    expect(covered).toHaveLength(stub.leftOut!);
    expect(covered.reduce((sum, record) => sum + record.text.length, 0)).toBe(stub.chars!);
  }
});

test("turns past the window are announced with the read that pages to them", async () => {
  const seat = await world(Array.from({ length: 45 }, (_, index): Turn => ({ role: "assistant", text: `Short ${index}.`, minute: index })));
  await writeTranscript(seat.predecessor.file, [{ role: "user", text: "The first instruction.", minute: 0, via: operator },
    ...Array.from({ length: 45 }, (_, index): Turn => ({ role: "assistant", text: `Short ${index}.`, minute: index + 1 }))]);
  const { handoff } = (await take(seat)).sections;
  expect(handoff).toMatchObject({ complete: false, olderTurns: expect.any(String), count: 40 });
  expect(handoff).not.toHaveProperty("leftOut");
  const [read] = handoff.reads!;
  const first = await follow(seat, read!) as { cursor: string };
  const older = await follow(seat, { ...read!, args: { ...read!.args, cursor: first.cursor } }) as { records: Array<{ text: string }> };
  expect(older.records.at(-1)?.text).toEndWith("The first instruction.");
});

test("an instruction the old read cut arrives whole, and one no read returns whole is never shown in part", async () => {
  const long = `Do all of this: ${"step; ".repeat(1_000)}and stop before the deploy.`;
  const endless = `Begin here: ${"more; ".repeat(3_000)}but never publish.`;
  const seat = await world([{ role: "user", text: long, minute: 1, via: operator }]);
  const old = await follow(seat, { tool: "conversation_messages", args: { conversationId: seat.predecessor.id, roles: ["user", "assistant"], limit: 40 } }) as { records: Array<{ truncated?: boolean }> };
  expect(old.records[0]?.truncated).toBe(true);
  const whole = await take(seat);
  expect(whole.sections.handoff.complete).toBe(true);
  expect(turnsOf(whole)).toEqual([{ at: at(1), from: "operator", text: long }]);

  const cutSeat = await world([{ role: "user", text: endless, minute: 1, via: operator }, { role: "assistant", text: "Understood.", minute: 2 }]);
  const cut = await take(cutSeat);
  expect(cut.sections.handoff).toMatchObject({ complete: false, leftOut: 1, readerCut: expect.any(String) });
  expect(turnsOf(cut)[0]).toEqual({ at: at(1), from: "operator", leftOut: 1, chars: 16_000, readerCut: true });
  expect(JSON.stringify(cut)).not.toContain("Begin here");
});

test("orders and stops that do not fit are a refusal that names the older reads", async () => {
  const seat = await world(TURNS);
  for (let index = 0; index < 90; index++) giveOrder(seat.project, seat.predecessor.id, { words: `Order ${index}: ${"mind the harbour wall. ".repeat(16)}`.trim(), minute: index + 1 });
  const answer = await caller(seat.successor.id)("get_orchestrator", takeoverArgs(seat.project));
  expect(answer).toMatchObject({ ok: false, code: "seat_takeover_over_budget", retryable: false });
  withheld(answer);
  expect(bytes(answer)).toBeLessThan(2_048);
  const { reads } = (answer as unknown as { details: { reads: TakeoverRead[] } }).details;
  expect(reads.map(read => read.tool)).toEqual(["get_orchestrator", "conversation_messages", "seat_tick_settings", "list_pipelines", "agent_activity"]);
  expect((await follow(seat, reads[2]!)).operatorOrders).toHaveLength(90);
});

test("lanes that do not fit are named, and the read beside them returns exactly those", async () => {
  const seat = await world([]);
  writeBoard(Array.from({ length: 130 }, (_, index) => lane(seat.project, `pipeline_${String(index).padStart(3, "0")}`, { state: index === 7 ? "needs_review" : "needs_decision", stateDetail: `Question ${index}: ${"which berth? ".repeat(20)}` })));
  const { lanes } = (await take(seat)).sections;
  const rows = lanes.rows as Array<{ id: string; detail: string }>;
  expect(lanes).toMatchObject({ complete: false, open: 130, clipped: expect.any(String) });
  expect(rows[0]!.detail).toEndWith("…");
  const { count, ids } = lanes.leftOut as { count: number; ids?: string[] };
  expect(rows.length + count).toBe(130);
  const seen = new Set(rows.map(row => row.id));
  if (ids) expect(ids.some(id => seen.has(id))).toBe(false);
  const page = await follow(seat, lanes.reads![0]!) as { total: number };
  expect(page.total).toBe(ids ? count : 130);
});

test("a long standing note leaves whole and is pointed at, never shortened", async () => {
  const seat = await world(Array.from({ length: 8 }, (_, index): Turn => ({ role: "user", text: `Instruction ${index}: ${"hold the line. ".repeat(130)}`.trim(), minute: index, via: operator })));
  const note = `${"Berth ledger line. ".repeat(800)}The last line decides.`;
  writeSeatTickSettings(seat.project, { ...defaultSeatTickSettings(seat.project), monitorPrompt: note, updatedAt: at(1) });
  const answer = await take(seat);
  expect(turnsOf(answer).every(turn => turn.text)).toBe(true);
  expect(answer.sections.instructions).toMatchObject({ complete: false, leftOut: [{ what: "note", chars: note.length }] });
  expect(JSON.stringify(answer)).not.toContain("Berth ledger");
  expect(await follow(seat, answer.sections.instructions.reads![0]!)).toMatchObject({ monitorPrompt: note });
});

test("a source that fails is an incomplete section with its read, beside the ones that answered", async () => {
  const failing = () => { throw new Error("fixture store is busy"); };
  const cases: Array<[Parameters<typeof caller>[1], string, string, string?]> = [
    [{ taskSelectionSource: failing }, "stops", "list_tasks"],
    [{ pipelineSelectionSource: failing }, "lanes", "list_pipelines"],
    // What an ended episode still owes stands in the same record.
    [{ readTickSettings: failing }, "instructions", "seat_tick_settings", "commitments"],
    [{ pinnedTranscript: () => undefined }, "handoff", "conversation_messages"],
    [{ peekTickState: failing } as never, "commitments", ""],
  ];
  for (const [overrides, section, tool, beside] of cases) {
    const answer = await take(await world(TURNS), overrides);
    expect(answer.takeover.incomplete).toEqual([section, ...(beside ? [beside] : [])]);
    expect(answer.sections[section as keyof Answer["sections"]].reads?.[0]?.tool ?? "").toBe(tool);
  }
});

test("a lineage without a turn says so, and one whose transcript is gone asks for it", async () => {
  const empty = await world([]);
  expect((await take(empty)).sections.handoff).toMatchObject({ complete: true, predecessor: { conversationId: empty.predecessor.id, readable: false } });
  const gone = await world(TURNS);
  fs.rmSync(gone.predecessor.file);
  expect((await take(gone)).sections.handoff).toMatchObject({ complete: false, unreadable: true, reads: [{ tool: "conversation_messages" }] });
});

test("the last readable ancestor stands in for a predecessor that never spoke", async () => {
  const seat = await world(TURNS);
  // The committed successor said nothing and is replaced in turn.
  await writeTranscript(seat.successor.file, []);
  const next = await conversation([]);
  designate(seat.project, next.id, `${KEY}-heir-${seat.project}`, at(303));
  const answer = await caller(next.id)("get_orchestrator", takeoverArgs(seat.project, { designation: `${KEY}-heir-${seat.project}` })) as unknown as Answer;
  expect(answer.sections.handoff).toMatchObject({ complete: true, predecessor: { conversationId: seat.predecessor.id, replaced: seat.successor.id } });
});

test("a cancelled call ends without an answer", async () => {
  const seat = await world(TURNS);
  const cancel = new AbortController();
  const answer = await caller(seat.successor.id, { pinnedTranscript: file => { cancel.abort(new Error("the client left")); return openPinnedTranscript(file); } })(
    "get_orchestrator", takeoverArgs(seat.project), { signal: cancel.signal });
  expect(answer).toMatchObject({ ok: false, error: "the client left" });
  withheld(answer);
});

test("the ordinary answers are what they were: no takeover fields, no new author", async () => {
  const seat = await world(TURNS);
  const read = caller(seat.successor.id);
  const ordinary = await read("get_orchestrator", { project: seat.project, designation: keyOf(seat.project) });
  expect(ordinary).toMatchObject({ ok: true, designated: true, designation: { state: "committed" }, conversationId: seat.successor.id });
  expect(ordinary).not.toHaveProperty("takeover");
  const page = await read("conversation_messages", { conversationId: seat.predecessor.id }) as unknown as { records: Array<Record<string, unknown>> };
  expect(page.records.map(record => record.author)).toEqual([undefined, undefined]);
});

test("the handoff's own call waits, then takes over, and its older read stays whole beside it", async () => {
  const seat = await world([...TURNS, { role: "user", text: "Finish the crane lane first.", minute: 12, via: operator }], { committed: false });
  const { project, predecessor, successor } = seat;
  const calls = (prompt: string, tool: string) => [...prompt.matchAll(new RegExp(`${tool}\\((\\{[^)]*\\})\\)`, "g"))].map(match => JSON.parse(match[1]!) as Record<string, unknown>);
  const during: unknown[] = [];
  let prompt = "";
  const result = await executeOrchestratorRotation({ project, clientRequestId: keyOf(project), handoffNotes: "Mind the crane." }, {
    ...productionSeatCommandDependencies,
    resolveProject: named => ({ project: named, displayName: named }),
    conversationTarget: id => id ? { kind: "eligible", conversationId: id, path: predecessor.file, cwd: process.env.HOME!, project, engine: "codex" } : null,
    summarizeHandoffs: async () => ({ kind: "fallback", reason: "unavailable" }),
    launchSettlement: () => ({ kind: "unknown" }),
    engineReadiness: async () => "connected",
    startBoardReport: undefined,
    spawn: async body => {
      prompt = String(body.prompt);
      during.push(await caller(successor.id)("get_orchestrator", calls(prompt, "get_orchestrator")[0]!));
      return { status: 200, body: { ok: true, conversationId: successor.id, path: successor.file, launchId: "launch_takeover" } };
    },
  } as SeatCommandDependencies);
  expect(result.status).toBe(200);
  const [call] = calls(prompt, "get_orchestrator"), [older] = calls(prompt, "conversation_messages");
  expect(call).toEqual({ project, designation: keyOf(project), takeover: true });
  expect(during).toEqual([expect.objectContaining({ ok: true, designation: expect.objectContaining({ state: "pending" }) })]);
  withheld(during[0]);
  const committed = await caller(successor.id)("get_orchestrator", call!) as unknown as Answer;
  // Both reads name the same predecessor and hold the same words.
  expect(committed.sections.handoff).toMatchObject({ complete: true, predecessor: { conversationId: older!.conversationId } });
  const page = await follow(seat, { tool: "conversation_messages", args: older! }) as { records: Array<{ text: string }> };
  const words = page.records.map(record => record.text.replace(/^<!--[^>]*-->\n/, "")).reverse();
  expect(turnsOf(committed).map(turn => turn.text!)).toEqual(words);
  // The next rotation quotes this handoff without the call that would then answer abandoned.
  expect(splitMandate(activeSeat(project)!.mandate).handoffs.join("\n")).not.toContain(keyOf(project));
});

/* ── What it costs ────────────────────────────────────────────────────── */

test("a large board: the five older answers against this one and the reads it still asks for", async () => {
  const { seat, livenessSources } = await largeBoard();
  const { project, predecessor } = seat;
  const read = caller(seat.successor.id, { livenessSources });
  let calls = 0;
  const measure = async (tool: string, args: Record<string, unknown>) => {
    const answer = await read(tool, { ...args, clientRequestId: `measure-${++calls}` });
    if (!answer.ok) throw new Error(`${tool}: ${answer.error}`);
    return { answer: answer as unknown as Record<string, unknown>, size: bytes(answer) };
  };
  const old: Record<string, number> = {
    get_orchestrator: (await measure("get_orchestrator", { project, designation: keyOf(project) })).size,
    conversation_messages: (await measure("conversation_messages", { conversationId: predecessor.id, roles: ["user", "assistant"], limit: 40 })).size,
    seat_tick_settings: (await measure("seat_tick_settings", { project, verbose: true })).size,
    list_pipelines: 0,
    agent_activity: (await measure("agent_activity", { project })).size,
  };
  for (let cursor: unknown; ;) {
    const page = await measure("list_pipelines", { project, state: ["open"], limit: 50, ...(cursor ? { cursor } : {}) });
    old.list_pipelines! += page.size;
    if (!page.answer.hasMore) break;
    cursor = page.answer.nextCursor;
  }
  const answer = await take(seat);
  expect(answer.sections.orders).toMatchObject({ complete: true, count: 14 });
  expect(answer.sections.lanes).toMatchObject({ complete: true, open: 24 });
  const fallback: Record<string, number> = {};
  for (const name of answer.takeover.incomplete) {
    for (const [index, named] of answer.sections[name as keyof Answer["sections"]].reads!.entries()) {
      fallback[`${name}.${index}:${named.tool}`] = (await measure(named.tool, named.args)).size;
    }
  }
  // Not a fallback: the answer sends every seat to it.
  const separate = { agent_activity: (await measure("agent_activity", { project, liveOnly: true })).size };
  const sum = (sizes: Record<string, number>) => Object.values(sizes).reduce((total, value) => total + value, 0);
  const took = bytes(answer);
  console.log(`[seat takeover] ${JSON.stringify({ old, oldTotal: sum(old), takeover: took, sections: Object.fromEntries(Object.entries(answer.sections).map(([name, section]) => [name, bytes(section)])),
    incomplete: answer.takeover.incomplete, leftOutTurns: answer.sections.handoff.leftOut ?? 0, fallback, separate, newTotal: took + sum(fallback) + sum(separate) })}`);
  for (const turn of turnsOf(answer)) if (turn.from === "operator" || turn.from === "unproven") expect(turn.text).toBeString();
  expect(took).toBeLessThanOrEqual(SEAT_TAKEOVER_CAP_BYTES);
  expect(took + sum(fallback) + sum(separate)).toBeLessThan(sum(old));
});
