"use client";

import { ExternalLink, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";

import { Z } from "@/components/layers";
import { LogFeed } from "@/components/LogFeed";
import { useModalLayer } from "@/components/modalLayer";
import { useCloudTail, type CloudTailState } from "@/hooks/useCloudTail";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useLocale, type Locale, type TFunction } from "@/lib/i18n";
import { cloudEngine, cloudLabel } from "@/lib/pipelines/cloudStage";
import type { FileEntry } from "@/lib/types";

import type { StageCloudConversation } from "./pipelineModel";

/*
 * A cloud stage's conversation: what the agent does on the provider's machine,
 * read from the provider while this window is open and drawn by the same feed
 * a local conversation uses. It answers nothing and keeps nothing.
 */

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";
const noop = () => {};

/** The time of day, with its date when it is not today's: a slow-down may last longer than one. */
const clock = (at: number, locale: Locale) => new Intl.DateTimeFormat(locale === "uk" ? "uk-UA" : "en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit",
  ...(new Date(at).toDateString() === new Date().toDateString() ? {} : { day: "numeric", month: "short" }) }).format(at);

/** The attempt as the feed's description of a conversation. Its path names no file. */
function describedFile(conversation: StageCloudConversation, title: string, live: boolean): FileEntry {
  const engine = cloudEngine(conversation.runtime);
  return {
    path: `cloud:${conversation.pipelineId}:${conversation.stageId}:${conversation.attempt}`,
    root: engine === "claude" ? "claude-projects" : "codex-sessions",
    name: title, project: "", title, engine, fmt: engine, kind: "session", parent: null, mtime: 0, size: 0,
    activity: live ? "live" : "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null,
  };
}

/** The one line that says why the newest steps are not here, or null when they are. */
function notice(t: TFunction, locale: Locale, provider: string, conversation: StageCloudConversation, tail: CloudTailState): { kind: string; words: string } | null {
  if (tail.refused) return { kind: tail.refused, words: t(tail.refused === "login_changed" ? "cloudConversation.loginChanged" : tail.refused === "submitter_unknown" ? "cloudConversation.submitterUnknown" : "cloudConversation.unreadableHere") };
  if (tail.late) {
    const next = clock(tail.late.retryAt, locale);
    if (tail.late.reason === "rate_limited") return { kind: "rate_limited", words: t("cloudConversation.slowDown", { provider, next }) };
    return { kind: "late", words: tail.readAt === null ? t("cloudConversation.lateFirst", { provider, next }) : t("cloudConversation.late", { provider, time: clock(tail.readAt, locale), next }) };
  }
  if (tail.olderLate) {
    const next = clock(tail.olderLate.retryAt, locale);
    return { kind: `older-${tail.olderLate.reason}`, words: t(tail.olderLate.reason === "rate_limited" ? "cloudConversation.olderSlowDown" : "cloudConversation.olderLate", { provider, next }) };
  }
  if (conversation.runtime === "codex-cloud" && tail.live && !tail.hasSteps) return { kind: "codex-silent", words: t("cloudConversation.codexSilent") };
  return null;
}

export function CloudStageConversation({ conversation, stageName, onClose }: { conversation: StageCloudConversation; stageName: string; onClose: () => void }) {
  const { t, locale } = useLocale();
  const phone = useIsMobile();
  const frame = useRef<HTMLDivElement>(null);
  const [follow, setFollow] = useState(true);
  useModalLayer({ containerRef: frame, onClose });
  const tail = useCloudTail(conversation, follow);
  /* «Load earlier» is off while it loads, and a button that is off gives focus to the page underneath. */
  useEffect(() => {
    const at = document.activeElement;
    if (!at || at === document.body || frame.current?.contains(at) && at.matches(":disabled")) frame.current?.focus({ preventScroll: true });
  }, [tail.loadingOlder]);
  const provider = cloudLabel(conversation.runtime);
  const live = tail.live === true;
  const file = useMemo(() => describedFile(conversation, stageName, live),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the attempt; its state reaches the feed as `live`
    [conversation.pipelineId, conversation.stageId, conversation.attempt, conversation.runtime, stageName, live]);
  /* The window is drawn outside the card that opened it, but React still hands
     its events to that card. They end here; Tab goes on to the focus trap. */
  const own = useCallback((event: SyntheticEvent) => event.stopPropagation(), []);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Tab") return;
    event.stopPropagation();
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  };
  if (typeof document === "undefined") return null;

  const shown = conversation.state === "spawning" ? "running" : conversation.state;
  const tone = shown === "running" || shown === "committing" || shown === "reviewing" ? "bg-success" : shown === "failed" ? "bg-danger" : shown === "needs_decision" ? "bg-warning" : "bg-muted";
  const said = notice(t, locale, provider, conversation, tail);
  const status = tail.loading ? t("cloudConversation.opening")
    : tail.live === false ? t("cloudConversation.allRead")
      : tail.readAt !== null && !tail.late ? t("cloudConversation.updated", { time: clock(tail.readAt, locale) }) : null;
  return createPortal(
    <div
      className={`fixed inset-0 ${Z.modal} flex items-center justify-center bg-black/35 ${phone ? "" : "p-6"}`}
      data-cloud-conversation-scrim=""
      onPointerDown={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) onClose(); }}
      onClick={own} onPointerUp={own} onPointerMove={own} onMouseDown={own} onTouchStart={own} onTouchMove={own} onTouchEnd={own} onContextMenu={own} onKeyDown={onKeyDown}
    >
      <div
        ref={frame}
        role="dialog"
        aria-modal="true"
        aria-label={t("cloudConversation.aria", { stage: stageName })}
        tabIndex={-1}
        data-cloud-conversation={conversation.runtime}
        data-cloud-conversation-state={said?.kind ?? (tail.loading ? "opening" : tail.live ? "live" : "ended")}
        className={`flex min-h-0 w-full flex-col overflow-hidden bg-canvas text-primary outline-none ${phone ? "h-dvh pt-[env(safe-area-inset-top)]" : "h-full max-h-[900px] max-w-[1060px] rounded-surface border border-border shadow-2"}`}
      >
        <header className={`flex shrink-0 items-center gap-3 border-b border-border ${phone ? "py-1 pl-4 pr-1" : "px-6 py-2.5"}`}>
          <div className="min-w-0 flex-1">
            <h2 className="m-0 truncate text-title font-bold">{stageName}</h2>
            <p className="m-0 flex min-w-0 flex-wrap items-center gap-x-1.5 text-label text-secondary" data-cloud-conversation-status="">
              <span className={`h-2 w-2 shrink-0 rounded-full ${tone}`} aria-hidden />
              {/* Each part ends with its own dot, so a wrapped line never starts with one. */}
              <span><span className="font-semibold text-primary">{t(`kanban.graphState.${shown}`)}</span> ·</span>
              {status ? <span className="tabular-nums">{status} ·</span> : null}
              <span>{provider}, {t("cloudConversation.readOnly")}{conversation.attempts > 1 ? " ·" : ""}</span>
              {conversation.attempts > 1 ? <span>{t("cloudConversation.attempt", { n: conversation.position })}</span> : null}
            </p>
          </div>
          {conversation.taskUrl ? (
            <a
              href={conversation.taskUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-open-cloud={conversation.stageId}
              aria-label={t("pipelineStage.openCloudTaskAria", { stage: stageName })}
              className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-control text-label font-semibold text-secondary hover:bg-hover hover:text-primary ${phone ? "h-11 w-11" : "h-8 px-2.5"} ${FOCUS}`}
            >
              <ExternalLink className="h-4 w-4" aria-hidden />
              {phone ? null : <span>{t("pipelineStage.openCloudTask")}</span>}
            </a>
          ) : null}
          <button type="button" onClick={onClose} aria-label={t("common.close")} data-cloud-conversation-close="" className={`inline-flex shrink-0 items-center justify-center rounded-control text-secondary hover:bg-hover hover:text-primary ${phone ? "h-11 w-11" : "h-8 w-8"} ${FOCUS}`}>
            <X className="h-4 w-4" aria-hidden />
          </button>
        </header>
        {/* One polite line: a reader hears that steps are late once, not on every try. */}
        <div role="status" aria-live="polite" className="shrink-0">
          {said ? (
            <p data-cloud-conversation-notice={said.kind} className={`m-0 border-b border-border bg-sunken text-ui ${phone ? "px-4 py-2" : "px-6 py-2"} ${said.kind === "codex-silent" ? "text-secondary" : "text-warning"}`}>{said.words}</p>
          ) : null}
        </div>
        <LogFeed file={file} tail={tail} showSvc={false} lineFilter="" onStatus={noop} paused={false} follow={follow} setFollow={setFollow} compact={phone} readOnly />
        <p className={`m-0 shrink-0 border-t border-border text-label text-muted ${phone ? "px-4 pb-[max(6px,env(safe-area-inset-bottom))] pt-1.5" : "px-6 py-1.5"}`}>{t("cloudConversation.notShown")}</p>
      </div>
    </div>,
    document.body,
  );
}
