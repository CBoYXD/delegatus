import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale, translate, type Locale } from "@/lib/i18n";
import type { CloudTranscriptStep } from "@/lib/pipelines/cloudTranscriptContract";
import type { Pipeline } from "@/lib/pipelines/types";

/* The cloud conversation window over the real hook and the real feed: only the
 * route's answers are scripted, and every request the window makes is kept.
 * Time stands still unless a case moves it, frames and page timers included. */

const dom = new HappyWindow({ width: 1440, height: 900, url: "http://localhost/" });
const { MOBILE_LAYOUT_QUERY } = await import("@/lib/attention/eligibility");
let phone = false;
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: phone && query === MOBILE_LAYOUT_QUERY, media: query,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false });
/** The page's own timers and frames, on the clock the cases hold. Looked up when called, because each case installs that clock anew. */
Object.assign(dom, {
  setTimeout: (run: () => void, ms?: number) => setTimeout(run, ms), clearTimeout: (id: Timer) => clearTimeout(id),
  setInterval: (run: () => void, ms?: number) => setInterval(run, ms), clearInterval: (id: Timer) => clearInterval(id),
  requestAnimationFrame: (run: (at: number) => void) => setTimeout(() => run(performance.now()), 16), cancelAnimationFrame: (id: Timer) => clearTimeout(id),
});
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
const globals: Record<string, unknown> = {
  ResizeObserver: TestResizeObserver, requestAnimationFrame: dom.requestAnimationFrame, cancelAnimationFrame: dom.cancelAnimationFrame,
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement, Element: dom.Element,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, FocusEvent: dom.FocusEvent, getComputedStyle: dom.getComputedStyle.bind(dom),
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage, IntersectionObserver: undefined, IS_REACT_ACT_ENVIRONMENT: true,
};
const kept = Object.fromEntries([...Object.keys(globals), "fetch"].map(name => [name, (globalThis as Record<string, unknown>)[name]]));
Object.assign(globalThis, globals);

const { CloudStageConversation } = await import("./CloudStageConversation");
const { PipelineBlock } = await import("./PipelineBlock");
const { stageCloudConversation } = await import("./pipelineModel");
const { releaseFeedSession, takeFeedSession, pooledFeedSessionCountForTests, resetFeedSessionPoolForTests } = await import("@/components/feed/sessionPool");
const { createFeedSession } = await import("@/components/feed/parse");

const AT = "2026-11-01T17:20:00.000Z";
const claude = (id: string, record: Record<string, unknown>, kind: CloudTranscriptStep["kind"] = "step"): CloudTranscriptStep => ({ id, kind, lines: [JSON.stringify({ timestamp: AT, uuid: `event-${id}`, ...record })] });
const input = claude("1", { type: "user", isMeta: true, message: { role: "user", content: "Input part 1/1: build the window" } }, "input");
const prose = (id: string, text: string) => claude(id, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

let requests: string[] = [], answer: (url: string) => Response | Promise<Response>;
const mounted: Root[] = [];
const reply = (steps: CloudTranscriptStep[], live = true, before: string | null = null) => () => Response.json({ steps, before, live });
beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(AT) });
  phone = false; requests = []; setLocale("en"); answer = reply([input, prose("2", "Reading the brief.")]);
  globalThis.fetch = (async (target: string | URL | Request) => { const url = String(target instanceof Request ? target.url : target); requests.push(url); return answer(url); }) as unknown as typeof fetch;
});
afterEach(() => { for (const root of mounted.splice(0)) act(() => root.unmount()); dom.document.body.replaceChildren(); jest.useRealTimers(); });
afterAll(() => { Object.assign(globalThis, kept); });

const drain = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };
/** Moves the clock, a frame at a time, and lets what each step released finish. */
async function pass(ms: number, step = 16) {
  for (let left = ms; left > 0; left -= step) await act(async () => { jest.advanceTimersByTime(Math.min(step, left)); await drain(); });
}
/** What is due now, and the few frames that draw it: far less than any refresh waits. */
const settle = () => pass(80);
/** An answer the case gives when it chooses to. */
const held = () => { let release!: (response: Response) => void; const answered = new Promise<Response>(resolve => { release = resolve; }); return { answered, release }; };
async function mount(node: React.ReactNode) {
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  mounted.push(root);
  await act(async () => root.render(node)); await settle();
}
const q = (selector: string) => dom.document.querySelector(selector) as unknown as HTMLElement | null;
const all = (selector: string) => [...dom.document.querySelectorAll(selector)] as unknown as HTMLElement[];
const press = (target: HTMLElement, key: string) => act(() => { target.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event); });
/** What the stage's card calls the place it runs in. */
const cloudName = (lang: Locale, runtime: "claude-cloud" | "codex-cloud") => translate(lang, runtime === "claude-cloud" ? "kanban.identity.claudeCloud" : "kanban.identity.codexCloud");
const click = (target: HTMLElement | null) => act(() => { target!.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event); });

function lane(runtime: "claude-cloud" | "codex-cloud" = "claude-cloud", state = "running", attempts: Record<string, unknown>[] = [{}]): Pipeline {
  return { id: "lane-1", project: "p", state: "running", taskIds: [], cursor: { stageId: "build", state, input: null, activatedBy: null }, stages: [{ id: "build", kind: "run", runtime, prompt: "", next: null, effectiveRole: { engine: runtime === "claude-cloud" ? "claude" : "codex", roleId: "builder", model: "m", access: "read-write" }, role: { roleId: "builder" } }],
    runs: [{ stageId: "build", attempts: attempts.map((attempt, index) => ({ n: index + 1, state, startedAt: AT, completedAt: null, conversationId: null, agentPath: null, definition: { runtime },
      cloud: { phase: state === "running" ? "polling" : "completed", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" } }, ...attempt })) }] } as unknown as Pipeline;
}
let closed = 0, leaked: string[] = [];
function Opened({ pipeline }: { pipeline: Pipeline }) {
  const [open, setOpen] = useState(true);
  const conversation = stageCloudConversation(pipeline, "build")!;
  return (
    <div onKeyDown={event => leaked.push(`key:${event.key}`)} onClick={() => leaked.push("click")} onPointerDown={() => leaked.push("pointer")}>
      {open ? <CloudStageConversation conversation={conversation} stageName="Build" onClose={() => { closed++; setOpen(false); }} /> : null}
    </div>
  );
}
beforeEach(() => { closed = 0; leaked = []; });

test("a running stage opens as a named read-only window that draws the provider's steps and asks for nothing else", async () => {
  answer = reply([input, prose("2", "See [the report](/root/work/report.md), [notes](docs/notes.md), ![shot](/root/work/shot.png) and [the docs](https://example.com/docs)."),
    claude("3", { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "/root/work/shot.png" } }] } })]);
  await mount(<Opened pipeline={lane()} />);
  const dialog = q("[data-cloud-conversation]")!;
  expect(dialog.getAttribute("aria-label")).toBe("Cloud conversation of stage Build");
  expect(dialog.getAttribute("data-cloud-conversation-state")).toBe("live");
  expect(q("[data-cloud-conversation-status]")!.textContent).toMatch(/^running, updated \d\d:\d\d:\d\dClaude Code cloud, read-only$/);
  // The stage's input is a system row; nobody's own message is on screen.
  expect(all("[data-feed-key]").map(row => row.getAttribute("data-feed-kind"))).toEqual(["sysmsg", "prose", "tool"]);
  expect(all("[data-own-message]")).toHaveLength(0);
  expect(all("textarea, [contenteditable]")).toHaveLength(0);
  // Cloud paths are words here, a web link stays one, and no picture is asked for.
  expect(all("[data-file-link], img")).toHaveLength(0);
  expect(all("[data-foreign-path]").map(node => node.textContent)).toEqual(["the report", "notes", "[shot]"]);
  expect([...new Set(all("[data-feed-kind='prose'] a").map(node => node.getAttribute("href")))]).toEqual(["https://example.com/docs"]);
  // The app-wide runtime bus and the speech setting belong to every feed; no log, authorship, runtime session or file is looked up.
  expect(requests.filter(url => !["/api/runtime/snapshot?view=summary", "/api/tts/backend"].includes(url))).toEqual(["/api/pipelines/lane-1/transcript?stageId=build&attempt=1&limit=100"]);
});

test("the way to the provider's own page stays beside it", async () => {
  await mount(<Opened pipeline={lane()} />);
  const link = q("[data-cloud-conversation] a[data-open-cloud]")!;
  expect([link.getAttribute("href"), link.getAttribute("rel"), link.textContent]).toEqual(["https://claude.ai/code/session_1", "noopener noreferrer", "Open cloud task"]);
});

const states: [string, "claude-cloud" | "codex-cloud", string, () => Response, string, string | null][] = [
  ["a finished stage", "claude-cloud", "passed", reply([input, prose("2", "Done.")], false), "ended", null],
  ["a failed stage", "codex-cloud", "failed", reply([input], false), "ended", null],
  ["a silent Codex turn", "codex-cloud", "running", reply([input]), "codex-silent", "cloudConversation.codexSilent"],
  ["a Codex turn that lists nothing at all", "codex-cloud", "running", reply([]), "codex-silent", "cloudConversation.codexSilent"],
  ["a changed login", "claude-cloud", "running", () => Response.json({ code: "login_changed" }, { status: 409 }), "login_changed", "cloudConversation.loginChanged"],
  ["a task with no record of its sign-in", "claude-cloud", "passed", () => Response.json({ code: "submitter_unknown" }, { status: 409 }), "submitter_unknown", "cloudConversation.submitterUnknown"],
  ["a session that is gone", "claude-cloud", "passed", () => Response.json({ code: "not_found" }, { status: 404 }), "not_found", "cloudConversation.unreadableHere"],
  ["a slow-down", "codex-cloud", "running", () => Response.json({ code: "rate_limited", retryAfterMs: 60_000 }, { status: 429 }), "rate_limited", "cloudConversation.slowDownFirst"],
  ["an outage", "claude-cloud", "running", () => Response.json({ code: "unavailable" }, { status: 503 }), "late", "cloudConversation.lateFirst"],
];
for (const lang of ["en", "uk"] as Locale[]) for (const small of [false, true]) test.each(states)(`%s reads as itself (${lang}, ${small ? "phone" : "desktop"})`, async (_name, runtime, state, response, shown, key) => {
  setLocale(lang); phone = small; answer = response;
  await mount(<Opened pipeline={lane(runtime, state)} />);
  expect(q("[data-cloud-conversation]")!.getAttribute("data-cloud-conversation-state")).toBe(key ? shown : "ended");
  const said = q("[data-cloud-conversation-notice]");
  if (!key) {
    expect(said).toBeNull();
    expect(q("[data-cloud-conversation-status]")!.textContent).toContain(translate(lang, "cloudConversation.allRead"));
    expect(q("[data-cloud-conversation-status]")!.textContent).toContain(translate(lang, `kanban.graphState.${state as "passed" | "failed"}`));
  } else {
    // Up to the first parameter: the clock in the rest is the reader's.
    const words = translate(lang, key as "cloudConversation.slowDown", { provider: cloudName(lang, runtime), next: "@", time: "@" }).split("@")[0]!;
    expect(said!.textContent).toStartWith(words);
    expect(said!.closest("[role='status']")).not.toBeNull();
    // The notice is the one place that gives the reason: the feed under it adds no sentence of its own.
    if (response().status !== 200) expect(q("[data-log-feed-scroller]")!.textContent).toBe("");
  }
  expect(q("[data-cloud-conversation-place]")!.textContent).toBe(`${cloudName(lang, runtime)}, ${translate(lang, "cloudConversation.readOnly")}`);
  expect(q("[data-cloud-conversation-status]")!.textContent).not.toContain("·");
  expect(q("[data-cloud-conversation]")!.textContent).not.toContain("Claude Cloud");
  if (lang === "uk") expect(q("[data-cloud-conversation]")!.textContent).not.toContain("Codex Cloud");
  expect(q("[data-cloud-conversation]")!.textContent).toContain(translate(lang, "cloudConversation.notShown"));
});

const command = claude("3", { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "bun test src/lib/export.test.ts" } }] } });
for (const lang of ["en", "uk"] as Locale[]) for (const small of [false, true]) test.each([
  ["rate_limited", 429, "cloudConversation.slowDown"], ["unavailable", 503, "cloudConversation.late"], ["login_changed", 409, "cloudConversation.loginChanged"],
] as const)(`steps known only from an earlier read are dated and claim nothing about now: %s (${lang}, ${small ? "phone" : "desktop"})`, async (code, status, key) => {
  setLocale(lang); phone = small;
  const newest = reply([input, prose("2", "Next I run its test."), command]);
  answer = newest;
  await mount(<Opened pipeline={lane()} />);
  const feed = () => q("[data-cloud-conversation]")!;
  const live = () => [all("[data-live-tail-pill]").length, all("[data-turn-status]").length, all("[data-cloud-conversation] .animate-spin, [data-cloud-conversation] .animate-bounce").length > 0];
  expect(live()).toEqual(small ? [0, 0, true] : [1, 1, true]);
  expect(feed().textContent).not.toContain(translate(lang, "feed.wasRunning"));
  const read = q("[data-cloud-conversation-now]")!.textContent!.match(/\d\d:\d\d:\d\d/)![0];
  answer = () => Response.json({ code, ...(status === 429 ? { retryAfterMs: 60_000 } : {}) }, { status });
  await pass(5_000);
  const said = q("[data-cloud-conversation-notice]")!;
  expect(said.textContent).toStartWith(translate(lang, key, { provider: cloudName(lang, "claude-cloud"), time: read, next: "@" }).split("@")[0]!);
  expect((status === 409 ? q("[data-cloud-conversation-now]")! : said).textContent).toContain(read);
  expect(live()).toEqual([0, 0, false]);
  // The step stays, and says what was known of it.
  expect(all("[data-tool-row]")).toHaveLength(1);
  expect(q("[data-tool-row]")!.textContent).toContain(translate(lang, "feed.wasRunning"));
  expect(q("[data-tool-row]")!.textContent).not.toContain(translate(lang, "mobile2.feed.running", { summary: "@" }).split("@")[0]!);
  if (status === 409) return;
  answer = newest;
  await pass(61_000, 500);
  expect(q("[data-cloud-conversation-notice]")).toBeNull();
  expect(live()).toEqual(small ? [0, 0, true] : [1, 1, true]);
  expect(feed().textContent).not.toContain(translate(lang, "feed.wasRunning"));
});

test("an earlier attempt is named beside the place, with no mark between the parts", async () => {
  await mount(<Opened pipeline={lane("claude-cloud", "running", [{ state: "failed" }, {}])} />);
  expect([...q("[data-cloud-conversation-place]")!.children].map(part => part.textContent)).toEqual(["Claude Code cloud, read-only", "attempt 2"]);
});

test("Escape and × close the window, reading stops, and neither key nor press reaches the card under it", async () => {
  await mount(<Opened pipeline={lane()} />);
  const dialog = q("[data-cloud-conversation]")!;
  expect(dom.document.activeElement as unknown).toBe(dialog);
  press(dialog, "ArrowDown"); click(q("[data-cloud-conversation-status]"));
  expect(closed).toBe(0);
  press(dialog, "Escape");
  expect(closed).toBe(1);
  expect(q("[data-cloud-conversation]")).toBeNull();
  expect(leaked).toEqual([]);
  const read = requests.length;
  await pass(60_000, 1_000);
  expect(requests).toHaveLength(read);
});

test("the phone's stage list offers the conversation before the provider's page and opens it over the screen", async () => {
  const pipeline = lane("codex-cloud");
  const stage = pipeline.stages[0]!;
  const summary = { pipeline, chips: [{ stage, state: "running", rounds: 0, motion: "still" }], loops: [], views: new Map() } as never;
  await mount(<PipelineBlock summary={summary} density="screen" nowMs={Date.parse(AT)} />);
  const controls = all("[data-open-cloud-conversation], a[data-open-cloud]");
  expect(controls.map(control => control.textContent)).toEqual(["Open conversation", "Open cloud task"]);
  expect(controls[0]!.getAttribute("aria-label")).toStartWith("Read the cloud conversation of stage ");
  const transcripts = () => requests.filter(url => url.includes("/transcript?")).length;
  expect(transcripts()).toBe(0);
  click(controls[0]!); await settle();
  expect(q("[data-cloud-conversation='codex-cloud']")).not.toBeNull();
  expect(transcripts()).toBe(1);
  click(q("[data-cloud-conversation-close]"));
  expect(q("[data-cloud-conversation]")).toBeNull();
});

test("a lane another machine runs offers no conversation it could not read", async () => {
  const pipeline = lane();
  const summary = { pipeline, chips: [{ stage: pipeline.stages[0]!, state: "running", rounds: 0, motion: "still" }], loops: [], views: new Map() } as never;
  await mount(<PipelineBlock summary={summary} density="screen" nowMs={Date.parse(AT)} managedOn={{ reason: "elsewhere" } as never} />);
  expect(all("[data-open-cloud-conversation]")).toHaveLength(0);
});

test("only an attempt that ran in the cloud and holds its session has a conversation, an earlier one included", () => {
  const two = lane("claude-cloud", "running", [{ state: "failed" }, {}]);
  expect(stageCloudConversation(two, "build")).toMatchObject({ attempt: 2, position: 2, attempts: 2, runtime: "claude-cloud", state: "running" });
  expect(stageCloudConversation(two, "build", 1)).toMatchObject({ attempt: 1, position: 1, state: "failed" });
  expect(stageCloudConversation(two, "build", 3)).toBeNull();
  const none = (attempt: Record<string, unknown>) => expect(stageCloudConversation(lane("codex-cloud", "running", [attempt]), "build")).toBeNull();
  none({ cloud: undefined }); none({ cloud: { phase: "submitting", taskId: null } }); none({ cloud: { phase: "polling", taskId: "x" } });
  none({ conversationId: "conversation_local" }); none({ executionRuntime: "cloud-then-local" });
});

test("closing releases the cloud parser without changing the local pool", async () => {
  resetFeedSessionPoolForTests();
  // The pool is full of conversations of this machine; none may be pushed out.
  const local = Array.from({ length: 16 }, (_, index) => [`local-${index}`, createFeedSession({ engine: "claude", fmt: "claude", showSvc: false, lineFilter: "" })] as const);
  for (const [key, session] of local) releaseFeedSession(key, session);
  try {
    for (let visit = 0; visit < 2; visit++) {
      await mount(<Opened pipeline={lane()} />);
      expect(all("[data-feed-key]").length).toBeGreaterThan(0);
      expect(pooledFeedSessionCountForTests()).toBe(16);
      press(q("[data-cloud-conversation]")!, "Escape"); await settle();
      expect(q("[data-cloud-conversation]")).toBeNull();
      expect(pooledFeedSessionCountForTests()).toBe(16);
    }
    for (const [key, session] of local) expect(takeFeedSession(key)).toBe(session);
  } finally { resetFeedSessionPoolForTests(); }
});

for (const lang of ["en", "uk"] as Locale[]) test.each([
  ["rate_limited", 429, "cloudConversation.olderSlowDown"], ["unavailable", 503, "cloudConversation.olderLate"], ["login_changed", 409, "cloudConversation.loginChanged"],
] as const)(`a finished conversation says why earlier steps did not come: %s (${lang})`, async (code, status, key) => {
  setLocale(lang);
  const newest = reply([prose("2", "Done.")], false, "older");
  answer = url => url.includes("before=") ? Response.json({ code, retryAfterMs: 60_000 }, { status }) : newest();
  await mount(<Opened pipeline={lane("claude-cloud", "passed")} />);
  const load = all("[data-cloud-conversation] button").find(button => button.textContent === translate(lang, "feed.showEarlier"));
  if (!q("[data-cloud-conversation-notice]")) { click(load!); await settle(); }
  const said = q("[data-cloud-conversation-notice]")!;
  expect(said.textContent).toStartWith(translate(lang, key as "cloudConversation.olderLate", { provider: cloudName(lang, "claude-cloud"), next: "@" }).split("@")[0]!);
  // The steps already here stay, and asking again before the time changes nothing.
  expect(all("[data-feed-kind='prose']")).toHaveLength(1);
  const asked = () => requests.filter(url => url.includes("before=")).length;
  expect(asked()).toBe(1);
  const again = all("[data-cloud-conversation] button").find(button => button.textContent === translate(lang, "feed.showEarlier"));
  if (again) { click(again); await settle(); }
  expect(asked()).toBe(1);
  // The button that was pressed goes off while it loads; focus stays in the window.
  expect(q("[data-cloud-conversation]")!.contains(dom.document.activeElement as unknown as Node)).toBe(true);
});

for (const outcome of ["a refusal", "earlier steps"] as const) test(`dialog waits for controlled history completion and retains focus: ${outcome}`, async () => {
  const history = held(), newest = reply([prose("9", "Done.")], false, "older");
  answer = url => url.includes("before=") ? history.answered : newest();
  await mount(<Opened pipeline={lane("claude-cloud", "passed")} />);
  const dialog = q("[data-cloud-conversation]")!;
  const load = () => all("[data-cloud-conversation] [data-log-feed-scroller] button").find(button => [translate("en", "feed.showEarlier"), translate("en", "common.loading")].includes(button.textContent ?? "")) as HTMLButtonElement | undefined;
  act(() => load()!.focus());
  expect(dom.document.activeElement as unknown).toBe(load()!);
  click(load()!);
  // Minutes pass, and the window goes on waiting for the one answer it asked for.
  for (const wait of [0, 80, 120_000]) {
    await pass(wait, 1_000);
    expect([load()!.disabled, load()!.textContent]).toEqual([true, translate("en", "common.loading")]);
    expect(q("[data-cloud-conversation-notice]")).toBeNull();
    expect(dialog.contains(dom.document.activeElement as unknown as Node)).toBe(true);
    expect((dom.document.activeElement as unknown as HTMLButtonElement).disabled).not.toBe(true);
  }
  expect(requests.filter(url => url.includes("before="))).toHaveLength(1);
  await act(async () => { history.release(outcome === "a refusal" ? Response.json({ code: "rate_limited", retryAfterMs: 60_000 }, { status: 429 }) : reply([prose("8", "Before that.")], false)()); await drain(); });
  if (outcome === "a refusal") {
    expect(q("[data-cloud-conversation-notice]")!.getAttribute("data-cloud-conversation-notice")).toBe("older-rate_limited");
    expect([load()!.disabled, load()!.textContent]).toEqual([false, translate("en", "feed.showEarlier")]);
  } else {
    await settle();
    expect(all("[data-feed-kind='prose']").map(row => row.textContent!.includes("Before that."))).toEqual([true, false]);
    expect(q("[data-cloud-conversation-notice]")).toBeNull();
  }
  expect(dialog.contains(dom.document.activeElement as unknown as Node)).toBe(true);
});

test.each([
  ["claude-cloud", Array.from({ length: 100 }, (_, index): CloudTranscriptStep => ({ id: String(index + 10), kind: "step", lines: [] })), prose("9", "The first step drawn.")],
  ["codex-cloud", [], { id: "9", kind: "step", lines: [JSON.stringify({ timestamp: AT, type: "event_msg", payload: { type: "item_completed", item: { type: "agentMessage", id: "9", text: "The first step drawn." } } })] } as CloudTranscriptStep],
] as const)("desktop empty terminal page can open earlier visible steps: %s", async (runtime, silent, first) => {
  const newest = reply([...silent], false, "older");
  answer = url => url.includes("before=") ? reply([first], false)() : newest();
  await mount(<Opened pipeline={lane(runtime, "passed")} />);
  const asked = () => requests.filter(url => url.includes("/transcript?"));
  expect(all("[data-feed-key]")).toHaveLength(0);
  expect(asked()).toHaveLength(1);
  // The session said things before this page, so the feed may not claim that it never did.
  expect(q("[data-log-feed-scroller]")!.textContent).toContain(translate("en", "feed.empty"));
  const load = all("[data-cloud-conversation] button").find(button => button.textContent === translate("en", "feed.showEarlier"));
  expect(load).toBeDefined();
  click(load!); await settle();
  expect(all("[data-feed-key]").map(row => row.textContent!.includes("The first step drawn."))).toEqual([true]);
  // Nothing earlier is left, and an ended session is not asked again.
  expect(all("[data-cloud-conversation] button").some(button => button.textContent === translate("en", "feed.showEarlier"))).toBe(false);
  await pass(120_000, 1_000);
  expect(asked().map(url => new URL(url, "http://localhost").searchParams.get("before"))).toEqual([null, "older"]);
});
