import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

import { setLocale, translate, type Locale } from "@/lib/i18n";
import type { CloudTranscriptStep } from "@/lib/pipelines/cloudTranscriptContract";
import type { Pipeline } from "@/lib/pipelines/types";

/* The cloud conversation window over the real hook and the real feed: only the
 * route's answers are scripted, and every request the window makes is kept. */

const dom = new HappyWindow({ width: 1440, height: 900, url: "http://localhost/" });
const { MOBILE_LAYOUT_QUERY } = await import("@/lib/attention/eligibility");
let phone = false;
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: phone && query === MOBILE_LAYOUT_QUERY, media: query,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
const globals: Record<string, unknown> = {
  ResizeObserver: TestResizeObserver, requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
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

let requests: string[] = [], answer: (url: string) => Response;
const mounted: Root[] = [];
const reply = (steps: CloudTranscriptStep[], live = true, before: string | null = null) => () => Response.json({ steps, before, live });
beforeEach(() => {
  phone = false; requests = []; setLocale("en"); answer = reply([input, prose("2", "Reading the brief.")]);
  globalThis.fetch = (async (target: string | URL | Request) => { const url = String(target instanceof Request ? target.url : target); requests.push(url); return answer(url); }) as unknown as typeof fetch;
});
afterEach(() => { for (const root of mounted.splice(0)) act(() => root.unmount()); dom.document.body.replaceChildren(); });
afterAll(async () => { await new Promise(resolve => setTimeout(resolve, 20)); Object.assign(globalThis, kept); });

const settle = () => act(async () => { for (let index = 0; index < 6; index++) await new Promise(resolve => setTimeout(resolve, 5)); });
async function mount(node: React.ReactNode) {
  const root = createRoot(dom.document.body.appendChild(dom.document.createElement("div")) as unknown as HTMLElement);
  mounted.push(root);
  await act(async () => root.render(node)); await settle();
}
const q = (selector: string) => dom.document.querySelector(selector) as unknown as HTMLElement | null;
const all = (selector: string) => [...dom.document.querySelectorAll(selector)] as unknown as HTMLElement[];
const press = (target: HTMLElement, key: string) => act(() => { target.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event); });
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
  expect(q("[data-cloud-conversation-status]")!.textContent).toMatch(/^running ·updated \d\d:\d\d:\d\d ·Claude Cloud, read-only$/);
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
  ["a session that is gone", "claude-cloud", "passed", () => Response.json({ code: "not_found" }, { status: 404 }), "not_found", "cloudConversation.unreadableHere"],
  ["a slow-down", "codex-cloud", "running", () => Response.json({ code: "rate_limited", retryAfterMs: 60_000 }, { status: 429 }), "rate_limited", "cloudConversation.slowDown"],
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
    const words = translate(lang, key as "cloudConversation.slowDown", { provider: runtime === "claude-cloud" ? "Claude Cloud" : "Codex Cloud", next: "@", time: "@" }).split("@")[0]!;
    expect(said!.textContent).toStartWith(words);
    expect(said!.closest("[role='status']")).not.toBeNull();
  }
  expect(q("[data-cloud-conversation]")!.textContent).toContain(translate(lang, "cloudConversation.notShown"));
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
  await settle();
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
  expect(said.textContent).toStartWith(translate(lang, key as "cloudConversation.olderLate", { provider: "Claude Cloud", next: "@" }).split("@")[0]!);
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
