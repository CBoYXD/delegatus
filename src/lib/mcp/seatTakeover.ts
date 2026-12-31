import type { OrderView } from "@/lib/decisions/orderTypes";
import type { SeatTickInstructionLine } from "@/lib/monitor/seatTickInstructions";
import { createHash } from "node:crypto";

/*
 * The takeover read of a freshly seated orchestrator
 * (docs/design/seat-takeover-read.md): one bounded answer standing for the
 * five a new seat used to open with. This file decides what fits and says what
 * did not; every fact in it comes from the reader an ordinary tool uses, handed
 * over by `bindings.ts`, which also owns who may ask.
 *
 * Nothing is cut inside this answer: an item is whole or it is a stub that
 * says so, and a section that is not complete names the ordinary read that
 * fills it.
 */

export const SEAT_TAKEOVER_VERSION = 1;
export const SEAT_TAKEOVER_TARGET_BYTES = 24 * 1024;
export const SEAT_TAKEOVER_CAP_BYTES = 32 * 1024;
/** The turns the old handover told a successor to read. */
export const TAKEOVER_HISTORY_TURNS = 40;
/** The most characters of one turn the ordinary reader returns. */
export const TAKEOVER_TURN_CHARS = 16_000;
/** What the service adds around the answer: ok, toolName, request id, replayed. */
const ENVELOPE_BYTES = 256;
const LANE_TITLE_CHARS = 72;
const LANE_DETAIL_CHARS = 160;
/** A standing note up to this size goes in ahead of lanes and history: the read
    that would return it costs several times its length. */
const SMALL_NOTE_BYTES = 4 * 1024;
/** When the predecessor's statements do not all fit, only the newest go in:
    the read that returns the rest repeats them. */
const STATEMENT_TAIL_BYTES = 4 * 1024;
/** Past this many left-out lanes their ids cost more than the list read. */
const LANE_IDS_NAMED = 40;

export interface TakeoverRead { tool: string; args: Record<string, unknown> }
type Row = Record<string, unknown>;

/** One message of the predecessor, as `conversation_messages` returned it. */
export interface TakeoverRecord {
  role: string; ts: string | null; text: string; truncated?: boolean;
  author?: { kind: string; role?: string; name?: string; conversationId?: string; project?: string };
  parts?: ReadonlyArray<{ textStart: number; textEnd: number; author: { kind: string; role?: string } }>;
}
export interface TakeoverLane {
  id: string; title: string; state: string; cursor: { stageId: string; state: string } | null;
  pr?: string; hold?: string; detail?: string | null; review?: string; pausedFrom?: string; unconfirmedHosts?: number; unsettled?: string[];
}
export interface TakeoverSources {
  project: string;
  asOf: string;
  /** Authority, limits, settings and flags. Never dropped. */
  head: Row;
  /** Every order in force, newest first; null when the list could not be read. */
  orders: readonly OrderView[] | null;
  /** The holds of open tasks; null when they could not be read. */
  stops: { items: readonly Row[]; complete: boolean } | null;
  instructions: { lines: readonly SeatTickInstructionLine[]; note: string | null; revision: string; updatedAt: string | null } | null;
  lanes: { rows: readonly TakeoverLane[]; total: number; hidden: number; byState: Record<string, number> } | null;
  /** What the predecessor still owes, from durable records rather than its words. */
  commitments: {
    reportsOwed: readonly Row[] | null;
    lastReport: Row | null | "unreadable";
    uncertainSends: { items: readonly Row[]; complete: boolean } | null;
  };
  predecessor: null
    /** `empty`: its transcript was opened and holds no turn. Otherwise it could not be opened. */
    | { conversationId: string; readable: false; empty: boolean }
    | { conversationId: string; replaced: string | null; readable: true; history: { records: readonly TakeoverRecord[]; hasMore: boolean; lastRecordAt: string | null } | null };
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const revisionOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
const clip = (value: string, limit: number) => value.length <= limit ? value : `${value.slice(0, limit)}…`;

export const verboseSettingsRead = (project: string): TakeoverRead => ({ tool: "seat_tick_settings", args: { project, verbose: true } });
export const historyRead = (conversationId: string): TakeoverRead => ({ tool: "conversation_messages",
  args: { conversationId, roles: ["user", "assistant"], limit: TAKEOVER_HISTORY_TURNS } });
export const heldTasksRead = (project: string): TakeoverRead => ({ tool: "list_tasks", args: { project, openOnly: true, limit: 200 } });
const lanesRead = (project: string, ids?: readonly string[]): TakeoverRead => ({ tool: "list_pipelines",
  args: ids ? { project, ids } : { project, state: ["open"], limit: 200 } });
/** The five reads this answer stands for: where a refusal sends the caller. */
export const ordinaryTakeoverReads = (project: string, predecessor: string | null): TakeoverRead[] => [
  { tool: "get_orchestrator", args: { project } },
  ...(predecessor ? [historyRead(predecessor)] : []),
  verboseSettingsRead(project),
  lanesRead(project),
  { tool: "agent_activity", args: { project, liveOnly: true } },
];

/** What an order says of itself unless it says otherwise. */
const ORDER_DEFAULTS = { scope: "project", term: "changed", givenBy: "operator", about: "other" } as const;
function orderRow({ question, quote, ...order }: OrderView): Row {
  return { ...Object.fromEntries(Object.entries(order).filter(([key, value]) => ORDER_DEFAULTS[key as keyof typeof ORDER_DEFAULTS] !== value)),
    ...(question === order.decision ? {} : { question }), ...(quote === undefined || quote === order.decision ? {} : { quote }) };
}

/** Whose words a turn is. Only delivery evidence names an author: a user row
    without any is `unproven` and is never taken for a machine notice. */
function speaker(record: TakeoverRecord): string {
  if (record.role === "assistant") return "seat";
  if (record.parts?.length) return "batch";
  const { author } = record;
  if (!author) return "unproven";
  return author.kind === "agent" ? `agent:${author.role ?? "agent"}` : author.kind;
}
/** Human words and words nobody could attribute come before everything else. */
const mandatoryWords = (from: string) => from !== "seat" && !from.startsWith("agent:");

/** The delivery envelope Delegatus writes ahead of a structured message. It is
    the evidence behind `author`, and no part of what the author wrote. */
const DELIVERY_MARKER = /^<!-- llv:structured-user[^>]*-->\n?/;
const wordsOf = ({ author, text }: TakeoverRecord) => author ? text.replace(DELIVERY_MARKER, "") : text;

function turnRow(record: TakeoverRecord, from: string): Row {
  const { author } = record;
  return { at: record.ts, from,
    ...(author?.name ? { name: author.name } : {}),
    ...(author?.conversationId ? { conversationId: author.conversationId } : {}),
    ...(record.parts?.length ? { parts: record.parts.map(part => ({ from: part.author.kind === "agent" ? `agent:${part.author.role ?? "agent"}` : part.author.kind, start: part.textStart, end: part.textEnd })) } : {}),
    text: wordsOf(record) };
}
/** What stands in a left-out turn's place. Neighbours that are nobody's own
    instruction share one stub; a person's turn always has its own. */
function turnRows(records: readonly TakeoverRecord[], kept: ReadonlySet<number>): Row[] {
  const rows: Row[] = [];
  let run: { at: string | null; until: string | null; leftOut: number; chars: number; from: Record<string, number> } | null = null;
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!, from = speaker(record), chars = record.text.length;
    if (kept.has(index)) { run = null; rows.push(turnRow(record, from)); }
    else if (mandatoryWords(from) || record.truncated) { run = null; rows.push({ at: record.ts, from, leftOut: 1, chars, ...(record.truncated ? { readerCut: true } : {}) }); }
    else if (run) { run.until = record.ts; run.leftOut++; run.chars += chars; run.from[from] = (run.from[from] ?? 0) + 1; }
    else rows.push(run = { at: record.ts, until: record.ts, leftOut: 1, chars, from: { [from]: 1 } });
  }
  return rows;
}

/** The reads that return every left-out turn whole, one per role so neither
    pays for the other's length: the newest of that role, as deep as the oldest
    one left out. */
function leftOutTurnReads(conversationId: string, records: readonly TakeoverRecord[], leftOut: ReadonlySet<number>): TakeoverRead[] {
  return ["user", "assistant"].flatMap(role => {
    const missing = [...leftOut].filter(index => records[index]!.role === role);
    if (!missing.length) return [];
    const limit = records.slice(0, Math.max(...missing) + 1).filter(record => record.role === role).length;
    const longest = Math.max(...missing.map(index => records[index]!.truncated ? TAKEOVER_TURN_CHARS : records[index]!.text.length));
    return [{ tool: "conversation_messages", args: { conversationId, roles: [role], limit, maxChars: Math.min(TAKEOVER_TURN_CHARS, Math.max(1, Math.ceil(longest / 1_000)) * 1_000) } }];
  });
}

interface Kept { turns: Set<number>; lanes: Set<number>; lines: boolean; note: boolean; report: boolean }

function render(source: TakeoverSources, kept: Kept): Row {
  const { project, orders, stops, instructions, lanes, commitments, predecessor } = source;
  const settings = verboseSettingsRead(project);
  const sections: Record<string, Row> = {};

  sections.orders = orders === null
    ? { complete: false, unreadable: true, warning: "The order list could not be read. It is not empty: act on nothing an order may govern until you have read it.", reads: [settings] }
    : { complete: true, count: orders.length, revision: revisionOf(orders), ...(orders.length ? { defaults: ORDER_DEFAULTS, note: "An order says only what differs from defaults; a question or quote it leaves out repeats its decision." } : {}), newestFirst: orders.map(orderRow) };

  sections.stops = stops === null ? { complete: false, unreadable: true, reads: [heldTasksRead(project)] }
    : { complete: stops.complete, count: stops.items.length, revision: revisionOf(stops.items), ...(stops.items.some(item => String(item.title).endsWith("…")) ? { clipped: "… marks a shortened title; get_task(taskId) has it whole" } : {}), items: stops.items, ...(stops.complete ? {} : { reads: [heldTasksRead(project)] }) };

  if (!instructions) sections.instructions = { complete: false, unreadable: true, reads: [settings] };
  else {
    const left = [...(instructions.lines.length && !kept.lines ? [{ what: "lines", count: instructions.lines.length, chars: instructions.lines.reduce((sum, line) => sum + line.text.length, 0) }] : []),
      ...(instructions.note && !kept.note ? [{ what: "note", chars: instructions.note.length }] : [])];
    sections.instructions = { complete: left.length === 0, revision: instructions.revision, updatedAt: instructions.updatedAt,
      ...(kept.lines ? { lines: instructions.lines.map(instructionRow) } : {}), ...(kept.note ? { note: instructions.note } : {}),
      ...(left.length ? { leftOut: left, reads: [settings] } : {}) };
  }

  if (!lanes) sections.lanes = { complete: false, unreadable: true, reads: [lanesRead(project)] };
  else {
    const missing = lanes.rows.filter((_, index) => !kept.lanes.has(index));
    const unlisted = lanes.total - lanes.rows.length;
    const named = unlisted === 0 && missing.length > 0 && missing.length <= LANE_IDS_NAMED ? missing.map(lane => lane.id) : undefined;
    sections.lanes = { complete: missing.length === 0 && unlisted === 0, open: lanes.total, byState: lanes.byState, hiddenOpen: lanes.hidden, revision: revisionOf(lanes.rows),
      ...(lanes.rows.some(clippedLane) ? { clipped: "… marks a shortened title or detail; get_pipeline(pipelineId) has it whole" } : {}),
      rows: lanes.rows.filter((_, index) => kept.lanes.has(index)).map(laneRow),
      ...(missing.length || unlisted ? { leftOut: { count: missing.length + unlisted, ...(named ? { ids: named } : {}) }, reads: [lanesRead(project, named)] } : {}) };
  }

  const owed = commitments.reportsOwed, sends = commitments.uncertainSends, report = commitments.lastReport;
  const unread = [...(owed ? [] : ["reportsOwed"]), ...(sends ? [] : ["uncertainSends"]), ...(report === "unreadable" ? ["lastReport"] : [])];
  const reportLeft = report !== null && report !== "unreadable" && !kept.report;
  const author = predecessor?.conversationId;
  sections.commitments = { complete: !unread.length && !reportLeft && sends!.complete,
    ...(owed ? { reportsOwed: owed } : {}), ...(sends ? { uncertainSends: sends.items } : {}),
    ...(kept.report ? { lastReport: report } : report === null ? { lastReport: null } : {}),
    ...(unread.length ? { unreadable: unread } : {}), ...(reportLeft ? { leftOut: ["lastReport"] } : {}),
    ...(owed ? {} : { reportsOwedFrom: "your next wake lists them under their keys" }),
    // The predecessor's own calls hold the reports it filed and the sends it made.
    ...((reportLeft || !sends?.complete || report === "unreadable") && author ? { reads: [{ tool: "conversation_messages", args: { conversationId: author, kinds: ["tool_call"], limit: 40 } }] } : {}) };

  if (!predecessor) sections.handoff = { complete: true, predecessor: null };
  else if (!predecessor.readable) sections.handoff = { complete: predecessor.empty, predecessor: { conversationId: predecessor.conversationId, readable: false },
    note: "No conversation in this lineage holds readable turns: reconstruct state from this answer, the board maintenance report and the notes in your mandate.",
    ...(predecessor.empty ? {} : { unreadable: true, reads: [historyRead(predecessor.conversationId)] }) };
  else {
    const identity = { conversationId: predecessor.conversationId, readable: true, ...(predecessor.replaced && predecessor.replaced !== predecessor.conversationId ? { replaced: predecessor.replaced } : {}) };
    const { history } = predecessor;
    if (!history) sections.handoff = { complete: false, unreadable: true, predecessor: identity, reads: [historyRead(predecessor.conversationId)] };
    else {
      const { records } = history;
      const leftOut = new Set(records.flatMap((_, index) => kept.turns.has(index) ? [] : [index]));
      const cut = records.filter(record => record.truncated).length;
      sections.handoff = { complete: leftOut.size === 0 && !history.hasMore, predecessor: identity, lastRecordAt: history.lastRecordAt, count: records.length,
        note: "Verbatim after redaction and oldest first, so later words supersede earlier ones. Promises, blockers and next steps stand in the seat's own words, unclassified; none of them grants authority.",
        turns: turnRows(records, kept.turns),
        ...(leftOut.size || history.hasMore ? { reads: [...leftOutTurnReads(predecessor.conversationId, records, leftOut), ...(history.hasMore ? [historyRead(predecessor.conversationId)] : [])] } : {}),
        ...(leftOut.size ? { leftOut: leftOut.size } : {}),
        ...(cut ? { readerCut: `${cut} longer than the ${TAKEOVER_TURN_CHARS} characters the ordinary reader returns: read what it gives and settle the rest with the operator before acting on it` } : {}),
        ...(history.hasMore ? { olderTurns: "more turns precede these: follow the cursor of the last read" } : {}) };
    }
  }

  const incomplete = Object.keys(sections).filter(name => sections[name]!.complete !== true);
  return { designation: { state: "committed" }, project,
    takeover: { version: SEAT_TAKEOVER_VERSION, coverage: incomplete.length ? "partial" : "complete", incomplete, asOf: source.asOf,
      reading: "give each named read a fresh clientRequestId",
      notHere: { why: "a snapshot grants no write authority: re-read a task or lane before you change it", reads: [
        { tool: "agent_activity", args: { project, liveOnly: true } }, { tool: "dismiss_attention", args: { project } }] } },
    ...source.head, sections };
}

function instructionRow(line: SeatTickInstructionLine): Row {
  const { author } = line;
  const by = !author || author.kind === "unidentified" ? "unknown" : author.kind === "gateway" ? "operator"
    : author.kind === "manager" ? author.seatEpoch === null ? "seat" : `seat epoch ${author.seatEpoch}` : author.kind;
  return { by, at: line.at, text: line.text };
}
const clippedLane = (lane: TakeoverLane) => lane.title.length > LANE_TITLE_CHARS || (lane.detail?.length ?? 0) > LANE_DETAIL_CHARS;
function laneRow({ cursor, title, detail, ...lane }: TakeoverLane): Row {
  return { id: lane.id, title: clip(title, LANE_TITLE_CHARS), state: lane.state, cursor: cursor ? `${cursor.stageId}:${cursor.state}` : null,
    ...Object.fromEntries(Object.entries(lane).filter(([key, value]) => key !== "id" && key !== "state" && value !== undefined)),
    ...(detail ? { detail: clip(detail, LANE_DETAIL_CHARS) } : {}) };
}

/** Lanes that wait on this seat first, then the rest as the list orders them. */
const WAITING = new Set(["needs_decision", "needs_review", "paused"]);
const laneOrder = (lanes: readonly TakeoverLane[]) => lanes.map((lane, index) => ({ index, first: WAITING.has(lane.state) || !!lane.hold || !!lane.unsettled?.length }))
  .sort((a, b) => Number(b.first) - Number(a.first) || a.index - b.index).map(row => row.index);

/**
 * The answer, or null when what may not be left out (the head, every order and
 * every stop) does not fit under the cap. The rest is added whole, in the order
 * a mistake would cost most: what the predecessor still owes, the lanes, the
 * words of people, the standing instructions, and then, up to the target, the
 * predecessor's own statements and other agents' messages. The caller redacts
 * `source` first: the bytes counted here are the bytes that leave.
 */
export function assembleSeatTakeover(source: TakeoverSources): Row | null {
  const kept: Kept = { turns: new Set(), lanes: new Set(), lines: false, note: false, report: false };
  const cap = SEAT_TAKEOVER_CAP_BYTES - ENVELOPE_BYTES, target = SEAT_TAKEOVER_TARGET_BYTES - ENVELOPE_BYTES;
  const undo: Array<() => void> = [];
  let used = size(render(source, kept));
  const add = (bytes: number, limit: number, keep: () => void, drop: () => void) => {
    if (used + bytes > limit) return;
    used += bytes; keep(); undo.push(drop);
  };
  /* An addition is counted with the stub it replaces still standing, so the sum
     runs high. Taking the real size between kinds gives that room back. */
  const settle = () => { used = size(render(source, kept)); };
  const { commitments: { lastReport }, lanes, instructions, predecessor } = source;
  const addNote = () => { if (instructions?.note && !kept.note) add(size(instructions.note) + 8, cap, () => { kept.note = true; }, () => { kept.note = false; }); };
  if (lastReport && lastReport !== "unreadable") add(size(lastReport) + 16, cap, () => { kept.report = true; }, () => { kept.report = false; });
  if (instructions?.lines.length) add(size(instructions.lines.map(instructionRow)) + 9, cap, () => { kept.lines = true; }, () => { kept.lines = false; });
  if (instructions?.note && size(instructions.note) <= SMALL_NOTE_BYTES) addNote();
  for (const index of laneOrder(lanes?.rows ?? [])) {
    add(size(laneRow(lanes!.rows[index]!)) + 1, cap, () => { kept.lanes.add(index); }, () => { kept.lanes.delete(index); });
  }
  const records = predecessor?.readable ? predecessor.history?.records ?? [] : [];
  // Newest first, as read. A turn its reader already cut is never shown as if it were whole.
  const turns = (wanted: (from: string) => boolean) => records.flatMap((record, index) => {
    const from = speaker(record);
    return !record.truncated && wanted(from) ? [{ index, bytes: size(turnRow(record, from)) + 1 }] : [];
  });
  const addTurn = ({ index, bytes }: { index: number; bytes: number }, limit: number) => {
    if (!kept.turns.has(index)) add(bytes, limit, () => { kept.turns.add(index); }, () => { kept.turns.delete(index); });
  };
  for (let pass = 0; pass < 2; pass++) { settle(); for (const turn of turns(mandatoryWords)) addTurn(turn, cap); }
  addNote();
  settle();
  /* A role is worth completing: its read then falls away. Short of that the
     turns shown would be read twice, so statements keep a tail and messages of
     other agents stay with their read. */
  const total = (rows: readonly { bytes: number }[]) => rows.reduce((sum, row) => sum + row.bytes, 0);
  const statements = turns(from => from === "seat"), messages = turns(from => from.startsWith("agent:"));
  const tail = used + total(statements) <= target ? target : Math.min(target, used + STATEMENT_TAIL_BYTES);
  for (const turn of statements) addTurn(turn, tail);
  if (used + total(messages) <= target) for (const turn of messages) addTurn(turn, target);

  /* The sums above leave the pointers out of account. The rendered bytes
     decide, and the last thing added is the first to go. */
  let answer = render(source, kept);
  while (size(answer) > cap) {
    const drop = undo.pop();
    if (!drop) return null;
    drop();
    answer = render(source, kept);
  }
  return answer;
}
