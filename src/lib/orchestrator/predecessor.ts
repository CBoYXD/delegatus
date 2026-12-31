import fs from "node:fs";
import { agentRegistry } from "@/lib/agent/registry";
import { pathAllowed } from "@/lib/scanner/roots";
import { hasUserAuthoredMessage } from "@/lib/session/reader";
import { orchestratorRevocations } from "./seats";

/* Which conversation holds the story a successor takes over, and the reads the
   handover names. The rotation (`seatCommand.ts`) and the takeover read
   (`mcp/seatTakeover.ts`) pick the same one through this file. */

/** One conversation as the Viewer can actually resolve it (#1757). */
export interface ResolvedConversation {
  conversationId: string;
  /** The transcript generation `conversation_messages` would page. */
  path: string;
  /** Whether that transcript records at least one turn to hand over. */
  holdsTurns: boolean;
  /** The launch checkout, when it is still on disk; null is not a defect. */
  cwd: string | null;
}

function isDirectory(candidate: string): boolean {
  try { return fs.statSync(candidate).isDirectory(); } catch { return false; }
}

/** The production reading of {@link ResolvedConversation}. */
export function resolvedSeatConversation(conversationId: string): ResolvedConversation | null {
  if (!conversationId) return null;
  const conversation = agentRegistry().conversation(conversationId as `conversation_${string}`);
  if (!conversation) return null;
  const transcriptPath = conversation.generations.at(-1)?.path?.trim();
  /* `pathAllowed` resolves the real path before comparing it with the scanner
     roots, so a transcript that has been removed fails here too — the same
     two refusals `conversation_messages` answers with, and no others. */
  if (!transcriptPath || !pathAllowed(transcriptPath)) return null;
  const cwd = conversation.generations.at(-1)?.launchProfile?.cwd?.trim();
  return {
    conversationId: conversation.id,
    path: transcriptPath,
    holdsTurns: hasUserAuthoredMessage(transcriptPath, conversation.engine),
    cwd: cwd && isDirectory(cwd) ? cwd : null,
  };
}

/** How far back a handover will walk a lineage looking for turns. A seat that
    rotated this many times with nothing readable behind it has no story to
    hand over, and the walk costs a transcript read per hop. */
const HANDOFF_LINEAGE_CAP = 8;

/** The one bounded read the successor is told to make, spelled the same way
    wherever the handover names a conversation. It carries no request key: the
    read needs none, and the 105 bytes pay for the takeover read's note beside it. */
export function predecessorReadCall(conversationId: string): string {
  return `conversation_messages(${JSON.stringify({ conversationId, roles: ["user", "assistant"], limit: 40 })})`;
}

/**
 * The newest conversation in this seat's lineage that ACTUALLY HOLDS TURNS
 * (#1757), starting at the incumbent and walking back through the revocations.
 *
 * The incident: a rotation seated a conversation whose launch died before its
 * transcript existed, and the next rotation's handover told the successor to
 * read that conversation's recent turns. `conversation_messages` answered that
 * the transcript was outside the scanner roots, `get_conversation` answered
 * «conversation not found», and the successor was left with a lineage of one
 * dead link and no way to know the real predecessor was one hop further back.
 *
 * Each hop is judged by WHAT THE CALL THE HANDOVER PRESCRIBES NEEDS, and by
 * nothing else: `conversation_messages` wants a registry row and a transcript
 * generation under a scanner root, so those are the two facts asked for, plus
 * the one question a handover cares about — does it hold turns? A stillborn
 * link answers no to all three and is skipped, never followed.
 *
 * What is deliberately NOT asked is whether the launch cwd still exists. An
 * orchestrator that ran in a worktree somebody has since deleted reads its own
 * transcript perfectly well, and dropping it from the handover would lose the
 * story for the same reason the incident did.
 */
export function readablePredecessor(
  project: string,
  incumbentConversationId: string | null,
  resolvedConversation: (conversationId: string) => ResolvedConversation | null = resolvedSeatConversation,
): { conversationId: string; cwd: string | null } | null {
  const holdsTurns = (conversationId: string | null): { conversationId: string; cwd: string | null } | null => {
    if (!conversationId) return null;
    const resolved = resolvedConversation(conversationId);
    return resolved?.holdsTurns ? { conversationId: resolved.conversationId, cwd: resolved.cwd } : null;
  };
  const incumbentHolds = holdsTurns(incumbentConversationId);
  if (incumbentHolds) return incumbentHolds;
  /* Newest-first: each revocation names the seat that ended and the successor
     that replaced it, so following `successorConversationId` backwards from the
     incumbent walks the lineage without trusting any single seat row to carry
     more than its own predecessor. */
  const lineage = orchestratorRevocations().filter((revocation) => revocation.project === project);
  const seen = new Set<string>([incumbentConversationId ?? ""]);
  let current = incumbentConversationId;
  for (let hop = 0; hop < HANDOFF_LINEAGE_CAP && current; hop += 1) {
    const link = [...lineage].reverse().find((revocation) => revocation.successorConversationId === current);
    const candidate = link?.conversationId ?? null;
    if (!candidate || seen.has(candidate)) return null;
    seen.add(candidate);
    current = candidate;
    const held = holdsTurns(candidate);
    if (held) return held;
  }
  return null;
}
