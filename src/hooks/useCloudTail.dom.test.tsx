import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";

import { buildFeed } from "@/components/feed/parse";
import { setLocale } from "@/lib/i18n";
import type { CloudTranscriptStep } from "@/lib/pipelines/cloudTranscriptContract";
import type { FileEntry } from "@/lib/types";
import { gapLine, mergeNewest, useCloudTail, type CloudTailSource, type CloudTailState } from "./useCloudTail";

/* The window's reader over a scripted session: the route's answers come from
 * one list of steps, so what is read, when, and how much is all observable. */

const dom = new HappyWindow({ url: "http://localhost/" });
const kept = { window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator, localStorage: globalThis.localStorage, fetch: globalThis.fetch };
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true });
let hidden = false;
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
const setHidden = (value: boolean) => act(() => { hidden = value; dom.document.dispatchEvent(new dom.Event("visibilitychange")); });

const line = (id: string, words = id) => JSON.stringify({ type: "assistant", uuid: id, message: { role: "assistant", content: [{ type: "text", text: words }] } });
const step = (id: string, words?: string): CloudTranscriptStep => ({ id, kind: "step", lines: [line(id, words)] });
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => step(String(from + index)));

type Read = { at: number; before: string | null; limit: number; signal: AbortSignal };
let session: CloudTranscriptStep[], live: boolean, reads: Read[], answer: ((read: Read) => Response | Promise<Response> | null) | null;
let root: Root | null = null, state: CloudTailState;
const claude: CloudTailSource = { pipelineId: "lane-1", stageId: "build", attempt: 1, runtime: "claude-cloud" };
const codex: CloudTailSource = { ...claude, runtime: "codex-cloud" };

const drain = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };
const settle = () => act(drain);
/** Moves the clock in steps short enough that a read's own promises run between two timers. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 250) await act(async () => { jest.advanceTimersByTime(Math.min(250, left)); await drain(); });
}
function Probe({ source }: { source: CloudTailSource }) {
  const tail = useCloudTail(source);
  useLayoutEffect(() => { state = tail; });
  return null;
}
async function open(source: CloudTailSource) {
  root ??= createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  await act(async () => { root!.render(<Probe source={source} />); await drain(); });
  await act(async () => { jest.advanceTimersByTime(0); await drain(); });
}
const close = () => { if (root) act(() => root!.unmount()); root = null; };
const older = async () => { let added = 0; await act(async () => { added = await state.loadOlder(); }); return added; };
const words = () => buildFeed({ engine: "claude", fmt: "claude", path: "cloud", activity: "idle" } as FileEntry, state.lines, false, "").items.map(item => ("text" in item ? item.text : item.kind));

beforeEach(() => {
  jest.useFakeTimers({ now: Date.UTC(2026, 10, 1) });
  setLocale("en");
  hidden = false; session = range(1, 3); live = true; reads = []; answer = null;
  globalThis.fetch = (async (target: string, init: RequestInit) => {
    const query = new URL(target, "http://localhost").searchParams;
    const read = { at: Date.now(), before: query.get("before"), limit: Number(query.get("limit")), signal: init.signal! };
    reads.push(read);
    const scripted = await answer?.(read);
    if (scripted) return scripted;
    const end = read.before === null ? session.length : Number(read.before), from = Math.max(0, end - read.limit);
    return Response.json({ steps: session.slice(from, end), before: from > 0 ? String(from) : null, live });
  }) as unknown as typeof fetch;
});
afterEach(() => { close(); jest.useRealTimers(); });
afterAll(async () => { await new Promise(resolve => setTimeout(resolve, 5)); Object.assign(globalThis, kept, { IS_REACT_ACT_ENVIRONMENT: undefined }); });

test.each([[claude, 5_000, 10_000, 20], [codex, 15_000, 20_000, 30]] as const)("%o: a new step is on screen within its bound, and refreshes stay small", async (source, every, bound, size) => {
  await open(source);
  expect(state.loading).toBe(false);
  expect(state.lines).toHaveLength(3);
  // The provider lists a step right after a read: the worst case for the wait.
  session = [...session, step("4", "the new one")];
  const listed = Date.now();
  while (state.lines.length < 4 && Date.now() - listed < 60_000) await pass(250);
  expect(Date.now() - listed).toBeLessThanOrEqual(bound);
  await pass(every * 4);
  const gaps = reads.slice(1).map((read, index) => read.at - reads[index]!.at);
  expect(gaps.every(gap => gap >= every)).toBe(true);
  expect(reads.map(read => read.limit)).toEqual([100, ...reads.slice(1).map(() => size)]);
});

test("a slow answer does not stretch the rhythm", async () => {
  answer = () => new Promise(resolve => setTimeout(() => resolve(null as never), 3_000));
  await open(claude);
  await pass(20_000);
  const gaps = reads.slice(1).map((read, index) => read.at - reads[index]!.at);
  expect(gaps.length).toBeGreaterThan(2);
  expect(Math.max(...gaps)).toBeLessThanOrEqual(5_250);
});

test("closing the window ends every read, the one in flight included", async () => {
  await open(claude);
  answer = () => new Promise(() => {});
  await pass(5_000);
  expect(reads).toHaveLength(2);
  close();
  expect(reads[1]!.signal.aborted).toBe(true);
  await pass(120_000);
  expect(reads).toHaveLength(2);
});

test("a hidden page reads nothing and catches up when it is seen again", async () => {
  await open(claude);
  setHidden(true);
  await pass(120_000);
  expect(reads).toHaveLength(1);
  session = range(1, 30);
  setHidden(false);
  await pass(250);
  expect(state.lines).toHaveLength(30);
  expect(reads.slice(1).map(read => read.limit)).toEqual([20, 100]);
});

test("a window opened on a hidden page waits until it is seen", async () => {
  hidden = true;
  await open(claude);
  await pass(60_000);
  expect(reads).toHaveLength(0);
  setHidden(false); await pass(250);
  expect(reads).toHaveLength(1);
});

test("an ended stage is read once more and then left alone", async () => {
  await open(claude);
  session = [...session, step("last")]; live = false;
  await pass(120_000);
  expect(state.live).toBe(false);
  expect(words().at(-1)).toBe("last");
  expect(reads).toHaveLength(2);
  setHidden(true); setHidden(false); await pass(60_000);
  expect(reads).toHaveLength(2);
});

test("a finished stage opens with its newest 100 steps and reads back to its start", async () => {
  session = range(1, 250); live = false;
  await open(codex);
  expect(state.lines).toHaveLength(100);
  expect(state.hasMore).toBe(true);
  // A second request while one runs is not sent.
  let both: number[] = [];
  await act(async () => { both = await Promise.all([state.loadOlder(), state.loadOlder()]); });
  expect(both).toEqual([100, 0]);
  await settle();
  expect([state.linesStart, state.lines.length, state.prependGen]).toEqual([-100, 200, 1]);
  await older(); await settle();
  expect([state.linesStart, state.lines.length, state.hasMore]).toEqual([-150, 250, false]);
  expect(state.lines).toEqual(range(1, 250).flatMap(entry => entry.lines));
  expect(await older()).toBe(0);
  expect(reads).toHaveLength(3);
});

test("a page back that holds nothing to draw reads on to one that does", async () => {
  session = [...range(1, 10), ...range(11, 110).map(entry => ({ ...entry, lines: [] })), ...range(111, 210)]; live = false;
  await open(claude);
  expect(await older()).toBe(10); await settle();
});

test("steps missed beyond five pages leave one marker, in the reader's language, and none are invented", async () => {
  await open(claude);
  setHidden(true);
  session = range(1, 1_000);
  await pass(5_000); setHidden(false); await pass(250);
  expect(reads).toHaveLength(6);
  const at = state.lines.indexOf(gapLine("claude-cloud", "en"));
  expect(at).toBe(3);
  expect(state.lines.slice(0, 3)).toEqual(range(1, 3).flatMap(entry => entry.lines));
  expect(state.lines.slice(4)).toEqual(range(1_000 - 420 + 1, 1_000).flatMap(entry => entry.lines));
  act(() => setLocale("uk"));
  expect(state.lines[at]).toBe(gapLine("claude-cloud", "uk"));
  await pass(5_000);
  expect(state.lines.filter(entry => entry === gapLine("claude-cloud", "uk"))).toHaveLength(1);
});

test("a 429 is waited out for exactly as long as the provider asked", async () => {
  await open(claude);
  answer = () => Response.json({ code: "rate_limited", retryAfterMs: 42_000 }, { status: 429 });
  await pass(5_000);
  expect(reads).toHaveLength(2);
  expect(state.late).toEqual({ reason: "rate_limited", retryAt: Date.now() + 42_000 });
  expect(state.lines).toHaveLength(3);
  await pass(41_500);
  expect(reads).toHaveLength(2);
  answer = null;
  await pass(750);
  expect(reads).toHaveLength(3);
  expect(state.late).toBeNull();
});

test("other failures double the wait up to a minute, and one answer resets it", async () => {
  await open(claude);
  answer = () => Response.json({ code: "unavailable" }, { status: 503 });
  await pass(320_000);
  const gaps = reads.slice(1).map((read, index) => Math.round((read.at - reads[index]!.at) / 1_000));
  expect(gaps.slice(0, 7)).toEqual([5, 10, 20, 40, 60, 60, 60]);
  answer = null;
  await pass(60_000);
  const from = reads.length;
  await pass(11_000);
  expect(reads.length - from).toBeGreaterThanOrEqual(2);
});

test.each([["login_changed", 409], ["not_found", 404]] as const)("a %s refusal ends the reading", async (code, status) => {
  answer = () => Response.json({ code }, { status });
  await open(claude);
  await pass(120_000);
  expect(reads).toHaveLength(1);
  expect([state.refused, state.loading, typeof state.error]).toEqual([code, false, "string"]);
});

test("a member without access and a network failure are told apart", async () => {
  answer = () => Response.json({ code: "workspace_forbidden" }, { status: 403 });
  await open(claude);
  expect(state.refused).toBe("not_found");
  close();
  answer = () => Promise.reject(new Error("offline"));
  await open(claude);
  expect([state.refused, state.late?.reason]).toEqual([null, "unavailable"]);
});

test("a Codex turn that lists nothing says so until it lists a step", async () => {
  session = [{ id: "input", kind: "input", lines: [line("input")] }];
  await open(codex);
  expect(state.hasSteps).toBe(false);
  session = [...session, step("1")];
  await pass(15_250);
  expect(state.hasSteps).toBe(true);
});

test("a command that ends replaces its running form in place, however far back it is", async () => {
  const command = (status: string): CloudTranscriptStep => ({ id: "cmd", kind: "step", lines: [JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "commandExecution", id: "cmd", command: "sleep", status } } })] });
  session = [command("inProgress"), ...range(1, 50)];
  await open(codex);
  session = [command("completed"), ...range(1, 51)];
  await pass(15_250);
  expect(state.lines[0]).toContain('"status":"completed"');
  expect(state.lines).toHaveLength(52);
  await pass(15_000);
  expect(reads.map(read => read.limit)).toEqual([100, 81, 30]);
});

test("another attempt starts clean and drops an answer meant for the first", async () => {
  await open(claude);
  let release!: (response: Response) => void;
  answer = () => new Promise(resolve => { release = resolve; });
  await pass(5_000);
  answer = null; session = [step("other")];
  await open({ ...claude, attempt: 2 });
  release(Response.json({ steps: range(1, 9), before: null, live: true })); await settle();
  expect(words()).toEqual(["other"]);
});

/* ── The merge on its own ── */

test("the merge keeps identity when nothing changed and follows the provider's order where the two meet", () => {
  const window = range(1, 5);
  expect(mergeNewest(window, range(3, 5), false)).toBe(window);
  expect(mergeNewest(window, [], false)).toBe(window);
  const late = mergeNewest(window, [step("4"), step("late"), step("5"), step("6")], false);
  expect(late.map(entry => entry.id)).toEqual(["1", "2", "3", "4", "late", "5", "6"]);
  const gapped = mergeNewest(window, range(9, 10), true);
  expect(gapped.map(entry => entry.kind)).toEqual(["step", "step", "step", "step", "step", "gap", "step", "step"]);
  // A later stretch that covers both sides of a marker closes it.
  expect(mergeNewest(gapped, range(4, 10), false).map(entry => entry.id)).toEqual(range(1, 10).map(entry => entry.id));
});
