import { expect, test } from "bun:test";
import { isCloudStageAttempt, type CloudStageAttempt } from "./cloudStage";
import {
  applyUnsavedSubmission, heldUnsavedSubmission, holdUnsavedSubmission, joinCloudDiagnostics,
  releaseUnsavedSubmission, stageInputUnsent, type UnsavedSubmission,
} from "./cloudSubmissionRecovery";

const nonce = "b".repeat(32), deadlineAt = "2026-11-01T00:00:20.000Z";

function record(): CloudStageAttempt {
  return { phase: "submitting", environmentId: "task-1", branch: "lane", headSha: "c".repeat(40), deadlineAt: "2026-11-01T01:00:00.000Z",
    nextPollAt: "2026-11-01T00:00:00.000Z", polls: 0, taskId: null, taskUrl: null, model: null, error: "first", submissionUnresolved: true,
    claudeSubmission: { format: 2, nonce, startedAt: 1, sent: [] },
    submissionRecovery: { state: "running", deadlineAt, owner: { pid: 1, startIdentity: "start", bootEpoch: null }, firstError: "first" } };
}

const ending = (outcome: CloudStageAttempt | null = null): UnsavedSubmission => ({ nonce, deadlineAt, outcome, ended: "the lane changed" });

test("an ending without an outcome closes the admission as unknown and keeps the phase", () => {
  const cloud = record();
  expect(applyUnsavedSubmission(cloud, ending())).toBe(true);
  expect(cloud).toMatchObject({ phase: "submitting", error: "first", submissionRecovery: { state: "unknown", ended: "the lane changed" } });
  expect(isCloudStageAttempt(cloud)).toBe(true);
  /* Saved once: the same ending cannot overwrite it. */
  expect(applyUnsavedSubmission(cloud, ending())).toBe(false);
});

test.each([
  ["another submission", (cloud: CloudStageAttempt) => { cloud.claudeSubmission!.nonce = "d".repeat(32); }],
  ["another admission", (cloud: CloudStageAttempt) => { cloud.submissionRecovery!.deadlineAt = "2026-11-01T00:00:21.000Z"; }],
  ["custody already given up", (cloud: CloudStageAttempt) => { cloud.submissionAbandoned = { at: deadlineAt, reason: "released" }; }],
  ["a receipt saved since", (cloud: CloudStageAttempt) => { cloud.taskId = "cse_saved"; cloud.taskUrl = "https://claude.ai/code/session_saved"; }],
])("an ending is refused for %s", (_name, change) => {
  const cloud = record(); change(cloud);
  const before = structuredClone(cloud);
  const found = { ...record(), phase: "polling" as const, taskId: "cse_late", taskUrl: "https://claude.ai/code/session_late" };
  expect(applyUnsavedSubmission(cloud, ending(found))).toBe(false);
  expect(cloud).toEqual(before);
});

test("only a journal that proves nothing was sent is reported so", () => {
  expect(stageInputUnsent(record())).toBe(true);
  for (const journal of [{ sessionId: "cse_session" }, { sending: { digest: "e".repeat(64) } }, { sent: ["e".repeat(64)] },
    { lastToken: "f".repeat(32) }, { format: 3 }]) {
    const cloud = record(); Object.assign(cloud.claudeSubmission!, journal);
    expect(stageInputUnsent(cloud)).toBe(false);
  }
  const legacy = record(); delete legacy.claudeSubmission;
  expect(stageInputUnsent(legacy)).toBe(false);
});

test("joined diagnostics keep the earlier one first, once, within the record's limit", () => {
  expect(joinCloudDiagnostics("first", "second")).toBe("first; second");
  expect(joinCloudDiagnostics("first; second", "second")).toBe("first; second");
  expect(joinCloudDiagnostics("first", "first; second")).toBe("first; second");
  expect(joinCloudDiagnostics(undefined, "second")).toBe("second");
  expect(joinCloudDiagnostics("a".repeat(100), "b".repeat(5000))).toHaveLength(2000);
  expect(joinCloudDiagnostics("a".repeat(100), "b".repeat(5000)).startsWith("a".repeat(100))).toBe(true);
});

test.each([
  ["owner pid", { owner: { pid: 0, startIdentity: null } }],
  ["ending text", { ended: 4 }],
  ["first error text", { firstError: {} }],
])("a stored recovery with a malformed %s is refused", (_name, change) => {
  const cloud = record(); Object.assign(cloud.submissionRecovery!, change);
  expect(isCloudStageAttempt(cloud)).toBe(false);
});

test("held endings are bounded and the oldest goes first", () => {
  const held = Array.from({ length: 65 }, (_, n) => n + 1);
  for (const n of held) holdUnsavedSubmission("lane", "review", n, ending());
  expect(heldUnsavedSubmission("lane", "review", 1)).toBeUndefined();
  expect(heldUnsavedSubmission("lane", "review", 2)).toBeDefined();
  for (const n of held) releaseUnsavedSubmission("lane", "review", n);
  expect(heldUnsavedSubmission("lane", "review", 65)).toBeUndefined();
});
