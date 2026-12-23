"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useLocale, type Locale, translate } from "@/lib/i18n";
import type { CloudRuntime } from "@/lib/pipelines/cloudStage";
import {
  TRANSCRIPT_BACKOFF_MAX_MS, TRANSCRIPT_CATCH_UP_PAGES, TRANSCRIPT_FINAL_REFUSALS, TRANSCRIPT_OPEN_STEPS, TRANSCRIPT_REFRESH, TRANSCRIPT_REFUSALS,
  type CloudTranscriptRefusalCode, type CloudTranscriptReply, type CloudTranscriptStep,
} from "@/lib/pipelines/cloudTranscriptContract";

import type { LogTailState } from "./useLogTail";

/** The cloud stage attempt a window reads. */
export interface CloudTailSource {
  pipelineId: string;
  stageId: string;
  attempt: number;
  runtime: CloudRuntime;
}

/** A step, or the place where steps went by unread. */
export type CloudTailStep = CloudTranscriptStep | { id: string; kind: "gap" };

export interface CloudTailState extends LogTailState {
  /** Null until the first answer; false once the last read of an ended stage landed. */
  live: boolean | null;
  /** Why the newest steps are late, and when the next read is due (epoch ms). */
  late: { reason: "rate_limited" | "unavailable"; retryAt: number } | null;
  /** A refusal that ends the reading for as long as the window stays open. */
  refused: CloudTranscriptRefusalCode | null;
  /** When the provider last answered (epoch ms). */
  readAt: number | null;
  /** The provider listed something besides the stage's own input. */
  hasSteps: boolean;
}

/** Pages a scroll back may read while they hold nothing to draw. */
const OLDER_EMPTY_PAGES = 4;

/** Codex reports a command again when it ends, so a refresh reaches back to the oldest one still running. */
const stepsToRefresh = (steps: readonly CloudTailStep[], usual: number): number => {
  const recent = steps.slice(-TRANSCRIPT_OPEN_STEPS);
  const open = recent.findIndex((step) => step.kind === "step" && step.lines.some((line) => line.includes('"status":"inProgress"')));
  return open < 0 ? usual : Math.min(TRANSCRIPT_OPEN_STEPS, recent.length - open + usual);
};
const lineCount = (step: CloudTailStep): number => (step.kind === "gap" ? 1 : step.lines.length);
const sameStep = (left: CloudTailStep, right: CloudTailStep): boolean => left === right
  || left.kind !== "gap" && right.kind !== "gap" && left.kind === right.kind && left.lines.length === right.lines.length && left.lines.every((line, index) => line === right.lines[index]);

/**
 * The window with a newer stretch of the session merged in. `fresh` is
 * contiguous, oldest first. Where it meets the window, the provider's order
 * wins and a step it reported again (a command that has now ended) replaces its
 * earlier form in place. With `gap`, nothing joins the two: a marker says so.
 */
export function mergeNewest(window: readonly CloudTailStep[], fresh: readonly CloudTranscriptStep[], gap: boolean): readonly CloudTailStep[] {
  if (!fresh.length) return window;
  if (!window.length) return fresh;
  const freshIds = new Set(fresh.map((step) => step.id));
  const meets = window.findIndex((step) => freshIds.has(step.id));
  if (meets < 0) return [...window, ...(gap ? [{ id: `gap:${fresh[0]!.id}`, kind: "gap" as const }] : []), ...fresh];
  const held = new Map(window.map((step) => [step.id, step] as const));
  const merged = [
    ...window.slice(0, meets),
    ...window.slice(meets).filter((step) => step.kind !== "gap" && !freshIds.has(step.id)),
    ...fresh.map((step) => { const old = held.get(step.id); return old && sameStep(old, step) ? old : step; }),
  ];
  return merged.length === window.length && merged.every((step, index) => step === window[index]) ? window : merged;
}

/** A marker in the feed's own format, drawn as a system row in the reader's language. */
export function gapLine(runtime: CloudRuntime, locale: Locale): string {
  const words = translate(locale, "cloudConversation.gap");
  return runtime === "claude-cloud"
    ? JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: words } })
    : JSON.stringify({ type: "response_item", payload: { type: "message", role: "system", content: [{ type: "input_text", text: words }] } });
}

class ReadRefused extends Error {
  constructor(readonly code: CloudTranscriptRefusalCode, readonly retryAfterMs: number | null) { super(code); }
}

async function readPage(source: CloudTailSource, before: string | null, limit: number, signal: AbortSignal): Promise<CloudTranscriptReply> {
  const query = new URLSearchParams({ stageId: source.stageId, attempt: String(source.attempt), limit: String(limit), ...(before === null ? {} : { before }) });
  const response = await fetch(`/api/pipelines/${encodeURIComponent(source.pipelineId)}/transcript?${query}`, { cache: "no-store", signal });
  const body = await response.json().catch(() => null) as (Partial<CloudTranscriptReply> & { code?: unknown; retryAfterMs?: unknown }) | null;
  if (response.ok && body && Array.isArray(body.steps)) return { steps: body.steps, before: body.before ?? null, live: body.live === true };
  const code = typeof body?.code === "string" && Object.hasOwn(TRANSCRIPT_REFUSALS, body.code) ? body.code as CloudTranscriptRefusalCode
    // No sign-in and no access answer in the gate's own words; reading again changes neither.
    : response.status === 401 || response.status === 403 ? "not_found" : "unavailable";
  throw new ReadRefused(code, typeof body?.retryAfterMs === "number" ? body.retryAfterMs : null);
}

interface CloudView {
  key: string;
  steps: readonly CloudTailStep[];
  /** Absolute index of the first line, as `LogTailState.linesStart` counts it. */
  start: number;
  before: string | null;
  loading: boolean;
  live: boolean | null;
  late: CloudTailState["late"];
  refused: CloudTranscriptRefusalCode | null;
  readAt: number | null;
  changedAt: number | null;
  prependGen: number;
}

const emptyView = (key: string): CloudView => ({ key, steps: [], start: 0, before: null, loading: true, live: null, late: null, refused: null, readAt: null, changedAt: null, prependGen: 0 });

/**
 * A cloud stage's steps in the shape the feed reads a file tail in. It reads
 * while it is mounted and the page is visible, and at no other time: the newest
 * page on the provider's own rhythm, older pages when the reader scrolls back,
 * one last page once the stage has ended.
 */
export function useCloudTail(source: CloudTailSource): CloudTailState {
  const { locale } = useLocale();
  const { pipelineId, stageId, attempt, runtime } = source;
  const key = JSON.stringify([pipelineId, stageId, attempt, runtime]);
  const [view, setView] = useState<CloudView>(() => emptyView(key));
  if (view.key !== key) setView(emptyView(key));
  const viewRef = useRef(view);
  const [paused, setPaused] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderBusy = useRef<AbortController | null>(null);

  const update = useCallback((next: Partial<CloudView>) => {
    viewRef.current = { ...viewRef.current, ...next };
    setView(viewRef.current);
  }, []);

  useEffect(() => {
    const target: CloudTailSource = { pipelineId, stageId, attempt, runtime };
    const { everyMs, steps: refreshSteps } = TRANSCRIPT_REFRESH[runtime];
    if (viewRef.current.key !== key) viewRef.current = emptyView(key);
    let closed = false, failures = 0, notBefore = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let reading: AbortController | null = null;

    const refresh = async (signal: AbortSignal) => {
      const opening = viewRef.current.readAt === null;
      const known = new Set(viewRef.current.steps.map((step) => step.id));
      let page = await readPage(target, null, opening ? TRANSCRIPT_OPEN_STEPS : stepsToRefresh(viewRef.current.steps, refreshSteps), signal);
      const { live } = page;
      let fresh = page.steps;
      const meets = () => !known.size || page.before === null || page.steps.some((step) => known.has(step.id));
      for (let pages = 1; !opening && !meets() && pages < TRANSCRIPT_CATCH_UP_PAGES; pages += 1) {
        page = await readPage(target, page.before, TRANSCRIPT_OPEN_STEPS, signal);
        fresh = [...page.steps, ...fresh];
      }
      if (signal.aborted) return;
      const current = viewRef.current, steps = mergeNewest(current.steps, fresh, !meets());
      update({ steps, live, loading: false, late: null, readAt: Date.now(), ...(steps === current.steps ? {} : { changedAt: Date.now() }),
        // The first steps ever seen carry the way back; later ones only extend the front.
        ...(known.size ? {} : { before: page.before }) });
    };

    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      const { live, refused } = viewRef.current;
      if (closed || paused || reading || refused || live === false || document.visibilityState === "hidden") return;
      timer = setTimeout(() => { timer = null; void tick(); }, Math.max(0, notBefore - Date.now()));
    };
    const tick = async () => {
      const controller = new AbortController(), started = Date.now();
      reading = controller;
      try {
        await refresh(controller.signal);
        failures = 0;
        // Measured from the read's start, so a slow answer does not stretch the rhythm.
        notBefore = Math.max(started + everyMs, Date.now() + 1_000);
      } catch (error) {
        if (!controller.signal.aborted) {
          const code = error instanceof ReadRefused ? error.code : "unavailable";
          failures += 1;
          if (TRANSCRIPT_FINAL_REFUSALS.includes(code)) update({ refused: code, loading: false, late: null });
          else {
            const wait = error instanceof ReadRefused && error.retryAfterMs !== null ? error.retryAfterMs : Math.min(TRANSCRIPT_BACKOFF_MAX_MS, everyMs * 2 ** Math.min(failures, 6));
            notBefore = Date.now() + wait;
            update({ loading: false, late: { reason: code === "rate_limited" ? code : "unavailable", retryAt: notBefore } });
          }
        }
      } finally {
        if (reading === controller) reading = null;
        schedule();
      }
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        reading?.abort();
        if (timer) clearTimeout(timer);
        timer = null;
      } else schedule();
    };
    document.addEventListener("visibilitychange", visibility);
    schedule();
    return () => {
      closed = true;
      document.removeEventListener("visibilitychange", visibility);
      if (timer) clearTimeout(timer);
      reading?.abort();
      olderBusy.current?.abort();
    };
  }, [key, pipelineId, stageId, attempt, runtime, paused, update]);

  const loadOlder = useCallback(async (): Promise<number> => {
    if (olderBusy.current || viewRef.current.key !== key || viewRef.current.before === null) return 0;
    const controller = new AbortController();
    olderBusy.current = controller;
    setLoadingOlder(true);
    try {
      let before: string | null = viewRef.current.before, older: CloudTranscriptStep[] = [], added = 0;
      for (let pages = 0; pages < OLDER_EMPTY_PAGES && before !== null && !added; pages += 1) {
        const page: CloudTranscriptReply = await readPage({ pipelineId, stageId, attempt, runtime }, before, TRANSCRIPT_OPEN_STEPS, controller.signal);
        const held = new Set([...viewRef.current.steps, ...older].map((step) => step.id));
        older = [...page.steps.filter((step) => !held.has(step.id)), ...older];
        added = older.reduce((total, step) => total + step.lines.length, 0);
        before = page.before;
      }
      if (controller.signal.aborted || viewRef.current.key !== key) return 0;
      const current = viewRef.current;
      update({ steps: older.length ? [...older, ...current.steps] : current.steps, start: current.start - added, before, prependGen: current.prependGen + (added ? 1 : 0) });
      return added;
    } catch {
      return 0;
    } finally {
      if (olderBusy.current === controller) olderBusy.current = null;
      setLoadingOlder(false);
    }
  }, [key, pipelineId, stageId, attempt, runtime, update]);

  const lines = useMemo(() => view.steps.flatMap((step) => (step.kind === "gap" ? [gapLine(runtime, locale)] : step.lines)), [view.steps, runtime, locale]);
  const tickTime = useMemo(() => (view.changedAt === null ? null : new Date(view.changedAt)), [view.changedAt]);
  const clear = useCallback(() => {}, []);
  return {
    lines,
    linesStart: view.start,
    size: view.steps.reduce((total, step) => total + lineCount(step), 0),
    loading: view.loading,
    error: view.refused || view.late && !view.steps.length ? translate(locale, view.refused ? "cloudConversation.unreadable" : "cloudConversation.lateShort") : null,
    tickTime,
    paused,
    setPaused,
    clear,
    hasMore: view.before !== null,
    loadingOlder,
    loadOlder,
    prependGen: view.prependGen,
    live: view.live,
    late: view.late,
    refused: view.refused,
    readAt: view.readAt,
    hasSteps: view.steps.some((step) => step.kind === "step" && step.lines.length > 0),
  };
}
