import { statePath } from "@/lib/configDir";
import { CLAUDE_SUBMISSION_FORMAT, type CloudStageAttempt } from "./cloudStage";

/** What a Claude submission job knew and could not save
 * (docs/design/claude-code-cloud.md, "Interrupted submission recovery"). */
export type UnsavedSubmission = {
  nonce: string | undefined;
  /** The recovery admission the job saved; absent for the first dispatch. */
  deadlineAt: string | undefined;
  /** What the job tried to write; null when it ended before deciding. */
  outcome: CloudStageAttempt | null;
  ended: string;
};

/**
 * Put an unsaved ending on the record that admitted the job, in place. It moves
 * no lane and sends nothing. False leaves the record alone: another submission,
 * another admission, custody already given up, or an outcome saved since.
 */
export function applyUnsavedSubmission(cloud: CloudStageAttempt, unsaved: UnsavedSubmission): boolean {
  const { outcome, ended } = unsaved, recovery = cloud.submissionRecovery;
  if (cloud.taskId || cloud.submissionAbandoned || cloud.claudeSubmission?.nonce !== unsaved.nonce
    || recovery?.deadlineAt !== unsaved.deadlineAt) return false;
  if (outcome?.taskId) {
    /* A receipt is kept even on a record that failed meanwhile, without reviving it. */
    cloud.taskId = outcome.taskId;
    cloud.taskUrl = outcome.taskUrl;
    if (outcome.thread) cloud.thread = structuredClone(outcome.thread);
    cloud.model = outcome.model;
    cloud.submissionUnresolved = false;
    if (outcome.claudeSubmission) cloud.claudeSubmission = structuredClone(outcome.claudeSubmission);
    if (recovery) Object.assign(recovery, { state: "found", ended });
    if (cloud.phase === "submitting") {
      cloud.phase = "polling";
      cloud.nextPollAt = outcome.nextPollAt;
      cloud.deadlineAt = outcome.deadlineAt;
      delete cloud.error;
    }
    return true;
  }
  if (cloud.phase !== "submitting" || recovery && recovery.state !== "running") return false;
  if (outcome) {
    cloud.phase = outcome.phase;
    if (outcome.error) cloud.error = outcome.error;
    cloud.submissionUnresolved = outcome.submissionUnresolved;
    cloud.fallbackEligible = outcome.fallbackEligible;
    cloud.failures = outcome.failures;
    cloud.nextPollAt = outcome.nextPollAt;
    /* The session id alone: an input the journal never saved was never sent. */
    const sessionId = outcome.claudeSubmission?.sessionId;
    if (sessionId && cloud.claudeSubmission && !cloud.claudeSubmission.sessionId) cloud.claudeSubmission.sessionId = sessionId;
  }
  if (recovery) {
    const decided = outcome?.submissionRecovery?.state;
    Object.assign(recovery, { state: decided && decided !== "running" ? decided : "unknown", ended });
  }
  return true;
}

/** Whether the journal proves that no stage input left the controller. The
 * journal is saved before every send, and the run request carries only the
 * nonce, so a session without the input is the most that can exist. A later
 * journal format proves nothing here. */
export function stageInputUnsent(cloud: CloudStageAttempt): boolean {
  const journal = cloud.claudeSubmission;
  return !!journal && !cloud.taskId && (journal.format === undefined || journal.format === CLAUDE_SUBMISSION_FORMAT)
    && !journal.sessionId && !journal.sending && !journal.lastToken && !journal.complete && journal.sent.length === 0;
}

/** The earlier diagnostic stays first, so truncation never drops it. */
export function joinCloudDiagnostics(first: string | undefined, next: string): string {
  if (!first || next.includes(first)) return next.slice(0, 2000);
  return first.includes(next) ? first : `${first}; ${next}`.slice(0, 2000);
}

/* Endings the store refused, held for the next pass of this process. A restart
   loses them, and the durable admission then reads as interrupted. Shared by
   module instances, like the job registry. */
const UNSAVED_MAX = 64;
const host = globalThis as typeof globalThis & { __llvUnsavedCloudSubmissions?: Map<string, UnsavedSubmission> };
const unsavedEndings = host.__llvUnsavedCloudSubmissions ??= new Map<string, UnsavedSubmission>();
const key = (pipelineId: string, stageId: string, n: number) => JSON.stringify([statePath("pipelines"), pipelineId, stageId, n]);

export function holdUnsavedSubmission(pipelineId: string, stageId: string, n: number, unsaved: UnsavedSubmission): void {
  unsavedEndings.set(key(pipelineId, stageId, n), unsaved);
  if (unsavedEndings.size > UNSAVED_MAX) unsavedEndings.delete(unsavedEndings.keys().next().value!);
}

export function heldUnsavedSubmission(pipelineId: string, stageId: string, n: number): UnsavedSubmission | undefined {
  return unsavedEndings.get(key(pipelineId, stageId, n));
}

export function releaseUnsavedSubmission(pipelineId: string, stageId: string, n: number): void {
  unsavedEndings.delete(key(pipelineId, stageId, n));
}
