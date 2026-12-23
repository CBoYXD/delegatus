import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-transcript-route-"));
const savedState = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = root;

const { fixture, attempt, lane, submitted, step } = await import("@/lib/pipelines/engine.cloud.fixture");
const { createCloudTranscriptReader } = await import("@/lib/pipelines/cloudTranscript");
const { HostedRateLimit } = await import("@/lib/pipelines/cloudHostedErrors");
const { loadPipelines, savePipelines } = await import("@/lib/pipelines/store");
type CloudStageClient = import("@/lib/pipelines/cloudStage").CloudStageClient;

/* The route is mounted over the real store and the real reader; only the provider transport and the account choice are fakes. */
let transport: NonNullable<CloudStageClient["readTranscript"]>;
const original = await import("@/lib/pipelines/cloudTranscript");
const readCloudTranscript = createCloudTranscriptReader({
  client: () => ({ readTranscript: (input: Parameters<typeof transport>[0]) => transport(input) }) as unknown as CloudStageClient,
  account: () => ({ engine: "codex", accountId: "cloud-account", kind: "managed", home: path.join(root, "account"), transcriptRoot: root, env: { NODE_ENV: "test" } }),
});
mock.module("@/lib/pipelines/cloudTranscript", () => ({ ...original, readCloudTranscript }));
const route = await import("./route");

const get = (query: string, id = lane().id) => route.GET(new NextRequest(`http://localhost/api/pipelines/${id}/transcript?${query}`), { params: Promise.resolve({ id }) });
beforeEach(() => { savePipelines([]); transport = async () => ({ entries: [{ id: "i1", at: null, payload: { type: "agentMessage", id: "i1", text: "Reading the diff." } }], before: "older", scrub: value => value }); });
afterEach(() => { savePipelines([]); });
process.on("exit", () => { fs.rmSync(root, { recursive: true, force: true }); if (savedState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = savedState; });

async function running() {
  const f = await fixture();
  f.client.submit = async () => ({ taskId: "current-review-1", taskUrl: "https://example.com/cloud/current-review-1", thread: { threadId: "current-review-1", turnId: "turn-1" } });
  f.client.poll = async () => ({ state: "pending", model: "gpt-6.1-sol" });
  await submitted(f.h);
  return f;
}

test("the route answers one page of a running stage and serves no other method", async () => {
  await running();
  const response = await get("stageId=review&attempt=1&limit=20");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = await response.json();
  expect(body).toMatchObject({ before: "older", live: true, steps: [{ id: "i1", kind: "step" }] });
  expect(Object.keys(route).filter(name => /^(?:HEAD|POST|PUT|PATCH|DELETE)$/.test(name))).toEqual([]);
});

test("reading a stage leaves no file behind and changes no lane", async () => {
  await running();
  const files = () => (fs.readdirSync(root, { recursive: true }) as string[]).filter(name => !/-(?:wal|shm)$/.test(name)).sort();
  await get("stageId=review&attempt=1");
  const before = { files: files(), lanes: JSON.stringify(loadPipelines()) };
  for (const query of ["", "&limit=20", "&before=older"]) expect((await get(`stageId=review&attempt=1${query}`)).status).toBe(200);
  expect({ files: files(), lanes: JSON.stringify(loadPipelines()) }).toEqual(before);
});

test.each(["", "stageId=review", "stageId=review&attempt=0", "stageId=review&attempt=1&limit=101", "stageId=review&attempt=1&limit=0", "stageId=review&attempt=1&before=", `stageId=review&attempt=1&before=${"x".repeat(4097)}`])("a malformed read is refused before the lane is looked up: %s", async query => {
  let asked = false;
  transport = async () => { asked = true; throw new Error("not reached"); };
  const response = await get(query, "missing");
  expect(response.status).toBe(400);
  expect((await response.json()).code).toBe("invalid_request");
  expect(asked).toBe(false);
});

test("an unknown lane answers 404", async () => {
  const response = await get("stageId=review&attempt=1", "missing");
  expect([response.status, (await response.json()).code]).toEqual([404, "not_found"]);
});

test("a 429 in the window leaves the lane's stored record as it was, failure count included, and the engine keeps polling", async () => {
  const f = await running();
  const before = JSON.stringify(loadPipelines());
  transport = async () => { throw new HostedRateLimit("Codex Cloud handshake refused", "account-limit", 9_000); };
  for (let index = 0; index < 5; index++) {
    const response = await get("stageId=review&attempt=1");
    expect(response.status).toBe(429);
    expect((await response.json()).retryAfterMs).toBeGreaterThan(0);
  }
  expect(JSON.stringify(loadPipelines())).toBe(before);
  expect(attempt().cloud?.failures ?? 0).toBe(0);
  f.h.advanceWallClock(60_000);
  await step(f.h);
  expect(attempt().cloud).toMatchObject({ phase: "polling", observed: { state: "pending" } });
  expect(attempt().cloud?.failures ?? 0).toBe(0);
});
