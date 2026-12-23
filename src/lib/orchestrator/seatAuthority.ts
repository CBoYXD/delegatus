import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { agentRegistry } from "@/lib/agent/registry";

import type { AuthorizedManagerSeat } from "./authority";
import type { SeatWriteRefusal } from "./seatMutationGate";
import { canonicalOrchestratorProject, orchestratorRevocations, orchestratorSeatFor, orchestratorSeatSlotFor, writeRevokedOrchestratorSeatConversationsOrUnknown } from "./seats";

/** The revocation record could not be read before a write was admitted. */
export class SeatRevocationStoreUnavailableError extends Error {
  constructor() {
    super("orchestrator seat revocations are unavailable; retry the same request after the store recovers");
    this.name = "SeatRevocationStoreUnavailableError";
  }
}

/** A conversation whose seat revocation stands, and who holds that project now. */
export interface RevokedSeat {
  conversationId: string;
  project: string | null;
  successorConversationId: string | null;
}

/** Only a conversation that still has a standing seat revocation is one. A
    pending designation of it lifts nothing until it commits. */
export function revokedSeat(
  conversationId: string | null,
  resolveAlias: (id: string) => string = (id) => id,
): RevokedSeat | null {
  if (!conversationId) return null;
  const canonicalId = resolveAlias(conversationId);
  const revoked = writeRevokedOrchestratorSeatConversationsOrUnknown(resolveAlias);
  if (revoked === null) throw new SeatRevocationStoreUnavailableError();
  if (!revoked.has(canonicalId)) return null;
  const revocation = orchestratorRevocations()
    .filter((entry) => resolveAlias(entry.conversationId) === canonicalId)
    .sort((left, right) => right.seatEpoch - left.seatEpoch)[0];
  const successor = revocation && (orchestratorSeatFor(revocation.project).active?.conversationId ?? revocation.successorConversationId);
  return { conversationId, project: revocation?.project ?? null, successorConversationId: successor ?? null };
}

export function revokedSeatMessage(seat: RevokedSeat): string {
  return `orchestrator seat ${seat.conversationId} is revoked; current successor: ${seat.successorConversationId ?? "unavailable"}`;
}

export function revokedSeatPipelineRefusal(
  conversationId: string | null,
  resolveAlias: (id: string) => string = (id) => id,
): string | null {
  const seat = revokedSeat(conversationId, resolveAlias);
  return seat && revokedSeatMessage(seat);
}

/**
 * Whether this agent conversation may change anything, decided once for every
 * surface (#5490): the MCP tool policy and the HTTP mutation gate both ask
 * here. A record or an identity that cannot be read establishes no authority,
 * so the write is refused as retryable and nothing happens until it recovers.
 */
export function seatWriteRefusal(conversationId: string, resolveAlias?: (id: string) => string): SeatWriteRefusal | null {
  let seat: RevokedSeat | null;
  try { seat = revokedSeat(conversationId, resolveAlias); }
  catch {
    return { code: "orchestrator_seat_authority_unavailable", status: 503, retryable: true, error: new SeatRevocationStoreUnavailableError().message };
  }
  return seat && { code: "orchestrator_seat_revoked", status: 403, retryable: false, error: revokedSeatMessage(seat), seat };
}

/** The same decision for an HTTP request, whose caller is the conversation its
    capability names. A request that names none is not an agent's. */
export function agentSeatWriteRefusal(request: Pick<Request, "headers">): SeatWriteRefusal | null {
  let conversationId: string | null;
  try { conversationId = callerConversationId(request); }
  catch { return { code: "orchestrator_seat_authority_unavailable", status: 503, retryable: true, error: new SeatRevocationStoreUnavailableError().message }; }
  return conversationId === null ? null
    : seatWriteRefusal(conversationId, id => agentRegistry().canonicalConversationId(id as `conversation_${string}`));
}

/** The designation behind the project's current or launching seat, asked for
    again under its own key: the seat record answers it and nothing new starts.
    The caller is usually the seat it replaced. */
export function repeatsSeatDesignation(project: string, clientRequestId: string): boolean {
  if (!clientRequestId) return false;
  const { active, pending } = orchestratorSeatSlotFor(canonicalOrchestratorProject(project));
  return active?.intent.clientRequestId === clientRequestId
    || (pending?.intent.clientRequestId === clientRequestId && pending.intent.error === null);
}

/** A replaced seat speaking to the seat that holds its own project now, and to
    nobody else: the sender the relay records for that handoff. */
export function formerSeatHandoff(conversationId: string | null, project: string, resolveAlias?: (id: string) => string): (AuthorizedManagerSeat & { successorConversationId: string }) | null {
  const seat = revokedSeat(conversationId, resolveAlias);
  if (!seat?.project || canonicalOrchestratorProject(seat.project) !== canonicalOrchestratorProject(project)) return null;
  const successor = orchestratorSeatFor(seat.project).active?.conversationId;
  return successor ? { conversationId: seat.conversationId, path: null, project: seat.project, successorConversationId: successor } : null;
}
