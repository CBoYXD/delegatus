import { createHash } from "node:crypto";

import { expect, test, patchPipeline, pipelineRevision, savePipelines, fs, path } from "./engine.fixture";
import { HostedCloudError } from "./cloudHostedErrors";
import { startPipelineControllerJob, waitForPipelineControllerJob, settlePipelineControllerJobs } from "./controllerJobs";
import { pendingCloudDiff } from "./cloudStagePatch";
import { pipelineArtifactsDir } from "./store";
import { CONTAINER_TASK } from "./fixtures/cloudContainer";
import { lane, attempt, step, fixture, submitted } from "./engine.cloud.fixture";
import { builder, builderLane, type Lane, stepAfter, untilParked, parkStillRunning } from "./engine.cloud.collect.fixture";

// #5666: a finished Codex Cloud task whose diff can no longer be collected is
// given up only by an explicit, reasoned decision; everything else stays held.

type Harness = Parameters<typeof step>[0];
type Request = Parameters<typeof patchPipeline>[1];

const NEXT_TASK = "cloud-task-redo";
const EDITED = "Implement {{task}} with the corrected plan";

const decision = (over: Partial<Request> = {}): Request => ({ action: "resolve-decision", clientRequestId: "give-up-1",
  answer: "The hosted container is gone; redo the work", expectedStageId: lane().cursor!.stageId, expectedAttempt: attempt().n,
  expectedRevision: pipelineRevision(lane()), ...over });
const send = (h: Harness, request: Request, actor?: Parameters<typeof patchPipeline>[3]) =>
  patchPipeline(lane().id, request, h.ports, actor);
const retry = (h: Harness) => send(h, { action: "retry-stage" });
const editPrompt = (h: Harness) => send(h, { action: "override-stage", stageId: "build", prompt: EDITED });

/** Every submission after the first answers a new task that stays running. */
function nextSubmission(f: Lane) {
  const polled: string[] = [];
  Object.assign(f.h.ports.cloudClient!, {
    submit: async (input: (typeof f.submits)[number]) => {
      f.submits.push(input);
      return { taskId: NEXT_TASK, taskUrl: `https://example.com/cloud/${NEXT_TASK}` };
    },
    poll: async (input: { taskId: string }) => { polled.push(input.taskId); return { state: "pending" as const, model: "gpt-6.1-sol" }; },
  });
  return polled;
}

/** `retry-stage` only reserves the next attempt; the following passes create and submit it. */
async function redone(h: Harness) {
  for (let i = 0; i < 4 && lane().runs[0]!.attempts.length < 2; i++) await step(h);
  await submitted(h, NEXT_TASK);
}

/** The #5666 state: the turn finished, its container went away, the lane parked. */
async function uncollectableLane() {
  const f = await builderLane({ offline: true });
  await untilParked(f);
  expect(attempt().cloud).toMatchObject({ taskId: CONTAINER_TASK, observed: { state: "completed" },
    save: { offline: 5, ended: expect.any(String) } });
  return f;
}

async function expectHeld() {
  expect(lane().runs[0]!.attempts).toHaveLength(1);
  expect(attempt().cloud!.submissionAbandoned).toBeUndefined();
  expect(lane().decisionAnswers ?? []).toHaveLength(0);
}

test("an unchanged retry reattaches the finished task and an edit says it will not reach that attempt", async () => {
  const f = await uncollectableLane();
  try {
    const edited = await editPrompt(f.h);
    expect(edited.error).toBeUndefined();
    expect(edited.graphEdit).toMatchObject({ effect: "applied", appliesFromAttempt: 2 });
    expect(edited.graphEdit!.summary).toContain(`attempt 1 keeps its own definition`);
    expect(edited.graphEdit!.summary).toContain(CONTAINER_TASK);
    expect(edited.graphEdit!.summary).toContain("resolve-decision");
    for (let i = 0; i < 3; i++) {
      expect((await retry(f.h)).error).toBeUndefined();
      await untilParked(f);
    }
    // Collection stays the default: one attempt, one paid submission.
    await expectHeld();
    expect(attempt().definition!.prompt).not.toBe(EDITED);
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("an explicit decision gives the task up and the next retry runs the edited stage", async () => {
  const f = await uncollectableLane();
  try {
    expect((await editPrompt(f.h)).error).toBeUndefined();
    const before = structuredClone(attempt());
    const released = await send(f.h, decision());
    expect(released.error).toBeUndefined();
    expect(released).toMatchObject({ replayed: false, decisionAnswer: { stageId: "build", attempt: 1, nextAttempt: 2 } });
    // The release records the reason and starts nothing.
    expect(lane().state).toBe("needs_decision");
    expect(lane().runs[0]!.attempts).toHaveLength(1);
    expect(f.submits).toHaveLength(1);
    expect(attempt().cloud!.submissionAbandoned).toMatchObject({ reason: "The hosted container is gone; redo the work" });

    const polled = nextSubmission(f);
    expect((await retry(f.h)).error).toBeUndefined();
    // A repeated or late retry has no parked stage to start again.
    expect((await retry(f.h)).status).toBe(409);
    await redone(f.h);
    f.container.state.offline = false;
    const commands = f.container.calls.commands;
    await stepAfter(f, 60_000);
    const [old, next] = lane().runs[0]!.attempts;
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(f.submits).toHaveLength(2);
    expect(next!.definition!.prompt).toBe(EDITED);
    expect(next!.cloud).toMatchObject({ taskId: NEXT_TASK, headSha: lane().lastPassedCommit });
    // The given-up task keeps its evidence and is never read or applied again.
    expect(old!.cloud).toMatchObject({ taskId: CONTAINER_TASK, save: before.cloud!.save, result: before.cloud!.result });
    expect(old!.cloud!.patch).toBeUndefined();
    expect(old!.error).toBe(before.error!);
    expect(old!.verdict).toBeNull();
    expect(polled.filter(task => task === CONTAINER_TASK)).toHaveLength(0);
    expect(f.container.calls.commands).toBe(commands);
    expect(await f.git(lane().worktreeDir, "status", "--porcelain")).toBe("");
    expect(await f.git(lane().worktreeDir, "rev-parse", "HEAD")).toBe(lane().lastPassedCommit);
  } finally { await f.cleanup(); }
}, 180_000);

test("stale, unauthorized and empty decisions change nothing", async () => {
  const f = await uncollectableLane();
  try {
    const revision = pipelineRevision(lane());
    expect(await send(f.h, decision({ expectedRevision: "0".repeat(64) }))).toMatchObject({ status: 409, code: "STAGE_CHANGED" });
    expect(await send(f.h, decision({ expectedAttempt: 2 }))).toMatchObject({ status: 409, field: "expectedAttempt" });
    expect(await send(f.h, decision({ expectedStageId: "other" }))).toMatchObject({ status: 409, field: "expectedStageId" });
    expect(await send(f.h, decision({ answer: "  " }))).toMatchObject({ status: 400 });
    expect(await send(f.h, decision(), { kind: "agent", role: null, conversationId: "conversation-unrelated" })).toMatchObject({ status: 403 });
    expect(pipelineRevision(lane())).toBe(revision);
    await expectHeld();
  } finally { await f.cleanup(); }
}, 180_000);

test("concurrent and repeated decisions and retries release once and submit once", async () => {
  const f = await uncollectableLane();
  try {
    const first = decision(), second = decision({ clientRequestId: "give-up-2" });
    const results = await Promise.all([send(f.h, first), send(f.h, second)]);
    expect(results.filter(result => !result.error)).toHaveLength(1);
    expect(lane().decisionAnswers).toHaveLength(1);
    const winner = results[0]!.error ? second : first;
    expect(await send(f.h, winner)).toMatchObject({ replayed: true });
    expect(await send(f.h, { ...winner, answer: "Another reason" })).toMatchObject({ status: 409 });
    // A new request against the released lane names fresh work, not collection.
    const late = await send(f.h, decision({ clientRequestId: "give-up-3" }));
    expect(late.status).toBe(409);
    expect(late.error).toContain("retry-stage starts a fresh attempt");
    expect(lane().decisionAnswers).toHaveLength(1);

    nextSubmission(f);
    const retries = await Promise.all([retry(f.h), retry(f.h)]);
    expect(retries.filter(result => !result.error)).toHaveLength(1);
    await redone(f.h);
    await stepAfter(f, 60_000);
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(f.submits).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 180_000);

test("an export that is still being retried keeps the task", async () => {
  const f = await builderLane({ dropCommands: true });
  try {
    await stepAfter(f, 5_000); await stepAfter(f, 5_000);
    expect(lane().state).toBe("running");
    const running = await send(f.h, decision());
    expect(running.status).toBe(409);
    await expectHeld();
    // The window passes on outages alone: nothing proved the diff is gone.
    await stepAfter(f, 48 * 60 * 60_000);
    expect(lane().state).toBe("needs_decision");
    expect(attempt().cloud!.save!.ended).toBeUndefined();
    const parked = await send(f.h, decision());
    expect(parked.status).toBe(409);
    expect(parked.error).toContain("retry-stage collects the result of Codex Cloud task");
    await expectHeld();
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("a turn still running past the limit keeps the task", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    const refused = await send(f.h, decision());
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("retry-stage collects the result of Codex Cloud task");
    await expectHeld();
  } finally { await f.cleanup(); }
}, 180_000);

test("a verified diff kept on this machine is collected, never given up", async () => {
  const f = await uncollectableLane();
  try {
    const cloud = attempt().cloud!;
    const directory = path.join(pipelineArtifactsDir(lane().id), "cloud",
      createHash("sha256").update(JSON.stringify(["build", 1])).digest("hex"));
    const bytes = "diff --git a/kept b/kept\n", digest = createHash("sha256").update(bytes).digest("hex");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, `${digest}.patch`), bytes);
    await pendingCloudDiff(directory, JSON.stringify([lane().id, "build", 1, cloud.taskId, cloud.thread?.threadId,
      cloud.thread?.turnId, cloud.accountId ?? attempt().accountId, cloud.environmentId, cloud.branch, cloud.headSha]))
      .save({ patch: { digest, tree: "a".repeat(40) }, observed: cloud.observed! }, () => {});
    const refused = await send(f.h, decision());
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("a verified diff of the turn is already kept");
    await expectHeld();
  } finally { await f.cleanup(); }
}, 180_000);

test("a collection job still in flight keeps the task", async () => {
  const f = await uncollectableLane();
  try {
    const held = Promise.withResolvers<void>();
    expect(startPipelineControllerJob(lane().id, () => held.promise, async () => "held", "cloud-export")).toBe(true);
    const refused = await send(f.h, decision());
    held.resolve();
    await waitForPipelineControllerJob(lane().id, "cloud-export");
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("its collection is still settling");
    await expectHeld();
    expect((await send(f.h, decision())).error).toBeUndefined();
  } finally { await f.cleanup(); }
}, 180_000);

test("a finished export the lane refuses to collect can be given up", async () => {
  const f = await uncollectableLane();
  try {
    const ended = "Codex Cloud reviewed head changed during export";
    const record = lane();
    record.runs[0]!.attempts.at(-1)!.cloud!.save = { failures: 1, nextAt: f.h.ports.now(), completed: true, headChanged: true, ended };
    savePipelines([record]);
    const refused = await retry(f.h);
    expect(refused.status).toBe(409);
    expect(refused.error).toContain(ended);
    expect(refused.error).toContain("resolve-decision");
    await expectHeld();
    expect((await send(f.h, decision())).error).toBeUndefined();
    nextSubmission(f);
    expect((await retry(f.h)).error).toBeUndefined();
    await redone(f.h);
    expect(f.submits).toHaveLength(2);
  } finally { await f.cleanup(); }
}, 180_000);

test("a stage moved to another runtime keeps its existing way out", async () => {
  const f = await builderLane({ status: "inProgress" });
  try {
    await parkStillRunning(f);
    expect((await send(f.h, { action: "override-stage", stageId: "build", runtime: "local" })).error).toBeUndefined();
    const refused = await send(f.h, decision());
    expect(refused.status).toBe(409);
    expect(refused.error).toContain("retry-stage on the local runtime gives Codex Cloud task");
    // The next edit reaches the attempt a retry starts there, so it needs no note.
    const edited = await editPrompt(f.h);
    expect(edited.graphEdit!.summary).not.toContain(CONTAINER_TASK);
    await expectHeld();
    expect((await retry(f.h)).error).toBeUndefined();
    await step(f.h);
    expect(lane().runs[0]!.attempts).toHaveLength(2);
    expect(lane().runs[0]!.attempts[0]!.cloud!.submissionAbandoned).toBeDefined();
    expect(f.submits).toHaveLength(1);
  } finally { await f.cleanup(); }
}, 180_000);

test("a submission whose outcome is unknown is never given up", async () => {
  const { h, client, submits } = await fixture({ stages: [builder] as never });
  client.submit = async input => { submits.push(input); throw new HostedCloudError("Cloud connection lost after submission", "unavailable"); };
  for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await step(h);
  expect(attempt().cloud).toMatchObject({ taskId: null, submissionUnresolved: true });
  const refused = await send(h, decision());
  expect(refused.status).toBe(409);
  expect(refused.error).toContain("retry-stage refuses this attempt on every runtime");
  const edited = await editPrompt(h);
  expect(edited.graphEdit!.summary).toContain("retry-stage refuses this attempt on every runtime");
  expect((await retry(h)).status).toBe(409);
  await expectHeld();
  expect(submits).toHaveLength(1);
  await settlePipelineControllerJobs();
}, 90_000);

test("a finished read-only task is read again, not given up", async () => {
  const { h, client, submits } = await fixture();
  client.readFinalMessage = async () => ({ message: "Reply without a confirmed model", model: "another-model" });
  for (let i = 0; i < 8 && lane().state !== "needs_decision"; i++) await step(h);
  expect(attempt().cloud).toMatchObject({ observed: { state: "completed" } });
  const refused = await send(h, decision());
  expect(refused.status).toBe(409);
  expect(refused.error).toContain("retry-stage collects the result of Codex Cloud task");
  await expectHeld();
  expect((await retry(h)).error).toBeUndefined();
  expect(lane().runs[0]!.attempts).toHaveLength(1);
  expect(submits).toHaveLength(1);
  await settlePipelineControllerJobs();
}, 90_000);
