# Seat takeover in one bounded read

A newly seated orchestrator takes over with one bounded answer:
`get_orchestrator` gets an optional `takeover: true`, used with the designation
key. Without it nothing changes. This file is the contract; the code follows it.

This is a trial in the fork. It opens no upstream pull request.

## Acceptance

1. `docs/design/seat-takeover-read.md` in this branch is the contract; the code
   follows it.
2. Only the committed successor of this designation gets data. Pending, unknown,
   late and abandoned answer with the state and the recheck time only. Another
   caller, project, alias, forged proof, reused key after a revocation: refused
   before any protected section is built, and checked again before the answer
   leaves.
3. The answer holds: authority and revisions with their times, worker limit and
   counts, merge, release and report flags; ALL orders in force and stops; the
   predecessor's instructions; open lanes with id, state, cursor, PR and hold;
   the predecessor's recent human instructions word for word, promises,
   blockers, uncertain sends and next steps. Target 24 KiB, hard cap 32 KiB for
   the whole answer.
4. Nothing is cut silently. Each section says whether it is complete, what was
   left out, and the exact ordinary read that fills the gap. If the mandatory
   head does not fit, the answer is a refusal that points to the old path. An
   unreadable order list is never shown as an empty one.
5. The handoff text and the mandate offer the new read first and keep the old
   path for gaps, older servers and custom mandates. No obligation of the old
   path is lost.
6. No new store, no background job, no whole-store scan, no change of the
   ordinary answers, voice and observer reads.
7. Tests: each point of 2 to 5, a late order that overrides an earlier one, an
   oversized history, a truncated instruction, a rotation during the read. On a
   recorded-shape fixture of a large board (at least 20 open lanes, 14 orders,
   40 messages) report the size of the five old answers and of the new one,
   fallback reads included.
8. Type check, lint, the test files of every touched module and the privacy
   gate pass. A red that is also red on the base is named with the base run.

## Originating requirement

31 December 2026: build a trial of a combined seat takeover, one short read
instead of five large ones, for the operator's own build.

The five reads a new seat makes first are `get_orchestrator`,
`conversation_messages` (the predecessor), `seat_tick_settings`,
`list_pipelines` and `agent_activity`. Across four measured seats their first
answers came to 41–51k tokens, before the later designation recheck and a second
lane-list page.

## Read contract

Add an optional `takeover: true` to `get_orchestrator` with the designation key.
Omitting it preserves current behaviour. This is a projection on one read, with
no client-supplied predecessor id, path, scope override or arbitrary query.

- Branch on the option before the expensive health assembly.
- No second copy of the board and no background summarizer.
- `board_snapshot` covers placement and conversations
  (`src/lib/mcp/bindings.ts:7325–7380`) and `operator_snapshot` describes what
  the operator sees (`src/lib/mcp/bindings.ts:7827–7841`). Neither proves a
  designation or transfers the predecessor's obligations.

## Where to branch

| Place | What is there |
| --- | --- |
| `src/lib/mcp/server.ts:329–342` | `OPTIONAL_READ_KEY_TOOLS`, which includes `get_orchestrator` |
| `src/lib/mcp/server.ts:448` | `BOARD_READ_TOOLS`, the reads with board authority checks |
| `src/lib/mcp/server.ts:3336–3350` | which calls bypass receipt reuse |
| `src/lib/mcp/server.ts:3374–3384` | the answer's exit, including the board response authority check |
| `src/lib/mcp/server.ts:3450–3461` | the receipt-free execution path |
| `src/lib/mcp/server.ts:4838` | the tool description |
| `src/lib/mcp/server.ts:5917–5924` | the input schema (`passthrough`) |
| `src/lib/mcp/bindings.ts:5573–5623` | `orchestratorProjectBinding`, the project resolver |
| `src/lib/mcp/bindings.ts:5659–5673` | the start of `getOrchestrator` |
| `src/lib/mcp/bindings.ts:10991–11012` | the live `get_orchestrator` binding, with the seat-text branch |

Rules for the branch:

- Keep the project resolver.
- Reject a call in this mode that also carries `full`, seat-text or offset
  fields, or any unknown or forged field. Reject a `takeover` that is not the
  boolean `true`, string truthiness included.
- An unsupported server's normal answer must never count as a successful
  takeover. The answer carries an explicit version and coverage indicator, and
  the reader requires both.
- A keyed invocation of this mode bypasses receipt reuse, as the seat-text case
  does (`src/lib/mcp/server.ts:3343`). The ordinary optional read-key exception
  alone is insufficient: it covers only calls without a key
  (`src/lib/mcp/server.ts:3350`).
- The board authority and response checks normally reserved for the board reads
  cover this branch too.

Today the `designation` field only adds `designation.state` beside the whole
ordinary answer (`src/lib/mcp/bindings.ts:5663–5664`). The states come from
`designationStanding` (`src/lib/orchestrator/seats.ts:1225–1252`). `committed`
there says that the key holds the seat; it does not look at who is calling, so
this mode must check that itself.

## Sequence

The current handoff header prescribes a predecessor read of 40 messages with
`user` and `assistant` roles, newest first, with cursor continuation under a
fresh key. The ordinary and the shortened handoff both demand it
(`src/lib/orchestrator/seatCommand.ts:1896–1898`, `1922–1951`, `2225–2251`).

- Keep both unchanged until the new path passes its parity tests.
- Then both handoffs and the mandate offer the takeover read first, accept
  complete takeover coverage as meeting the predecessor-read obligation, and
  otherwise follow the missing reads explicitly.
- Preserve the existing case of no readable lineage, the ban on direct
  transcript access, the handoff digest and the wait on a pending designation.
- Do not stamp a custom mandate as the default.
- An edit of the default mandate moves its version and fingerprint
  (`src/lib/orchestrator/prompt.test.ts:302–310`).

## States

| State | Required reply and action |
| --- | --- |
| Pending, unknown, late or abandoned | The designation state and its bounded recheck timing, where the state has one. No protected payload. Change nothing until the designation is committed to this caller. A timeout cannot imply success. |
| Committed to the authenticated successor | The takeover answer, within the budget below. |
| Incomplete, over budget, unreadable or stale | Explicit per-section coverage, omissions, source revision and the exact ordinary read that resolves each gap. A stop or an unread order blocks dependent work. No partial sentence is offered as a decision. If even the mandatory head cannot fit, a bounded refusal that requires the old path. |

## Budget

Target 24 KiB for the total serialized answer, envelope included. Hard cap
32 KiB. The 24 KiB may be rebalanced between sections within the cap.

| Section | Reserve |
| --- | --- |
| Head: authority, revisions, as-of times, worker ceiling, active counts, merge and release flags, report debt | about 2 KiB |
| Current orders, stops, instruction changes, standing note status | 8 KiB |
| Lanes: id, state, cursor, PR, holds, exceptions | 6 KiB |
| Handoff from the predecessor | 8 KiB |

## Content and its sources

### Predecessor history

- Use same-project, authorized persisted owners.
- Select the same readable predecessor as the handoff does at the transition,
  including the last readable ancestor when the incumbent has no turns.
- Reuse the bounded normalized message path's pinned identity, workspace
  projection, author, redaction and truncation semantics
  (`src/lib/mcp/bindings.ts:4281–4399`).
- Include human instructions and corrections word for word, after the existing
  redaction, in the private response. Preserve chronology and later
  supersession.
- Include outstanding promises, blockers, uncertain sends, next actions and
  source identities.
- Replace a machine-generated notification with a pointer only when provenance
  and a covered durable event prove the duplication.
- Preserve an assistant commitment unless a corresponding durable record covers
  it.
- Unknown authorship, unmapped turns, cuts and ambiguous decisions require
  expansion.
- Never classify by a text prefix alone. An arbitrary summary must not authorize
  action.

**Important limit.** The first history pages of the four measured seats held 26,
26, 22 and 21 records. All reported `hasMore: false`, yet 4, 4, 3 and 2
user-role records on them were truncated. The user role also carries machine
notices. So pagination and truncation are carried independently. Affected text
is recovered through the authorized reader with a larger per-record limit and a
matching source identity, or from the original durable event. If it is still
cut, the section stays incomplete. The old first page alone cannot prove
completeness. The proposed budget can fail on real histories: report actual
fallback rates, and never credit a saving on a fallback that costs as much as
the old path.

### Orders

Use `src/lib/decisions/orderReads.ts:19–40`, which distinguishes an unreadable
list (`readOrdersInForce` throws, `seatOrders` returns null) from an empty one.
Preserve scope, expiry, author authority, holds, current decisions and later
amendments. Omit historical rationale only where the decision is
self-contained.

### Lanes

- Use the existing scalar selection and authorized paging of
  `src/lib/mcp/boardSelection.ts` and `src/lib/mcp/bindings.ts:7620–7659`,
  projecting before stages are constructed. The current `statusOnly` pattern
  computes stages and then discards them; avoid it here.
- Include parked and hidden counts, failures, unresolved custody, freshness,
  missing sources, and form and report obligations.
- Follow ordinary scoped pages with their original filters. Do not transfer a
  cursor between tools.

The affected task, lane, authority and revision are revalidated at action time.
A snapshot never grants write authority.

## Authority and work bounds

- Apply `assertWorkspaceMcpCall`, authenticated direct caller attribution, the
  active conversation and the seat epoch checks, as seat-text reads do
  (`src/lib/mcp/bindings.ts:10996–11008`), plus the binding of the designation
  to its successor.
- Check before access, after awaited work and before returning, including on
  reuse of a prior key.
- Use the same board and transcript access checks as each underlying path.
- Do not invoke the ordinary health path's registry-wide revocation filter
  (`src/lib/mcp/bindings.ts:5671`) or its synchronous transcript session read
  (`src/lib/mcp/bindings.ts:5738–5746`).
- Read a validated persisted projection or report it unavailable. No cold
  rebuild on the request thread.
- Use the one existing call deadline, cancellation and phase timing
  (`src/lib/mcp/server.ts:3355–3374`). Label waits by takeover source.
- Offload bounded file and database work to existing asynchronous execution.
  Scan only the selected capped page; stream or page overflow. Allocate no new
  cache. Never substitute a whole-store fallback.
- Carry a revision or watermark per source. Mixed revisions that affect
  authority require a fresh read.

## Contract and regression gates

These checks apply before the implementation changes shared behaviour.

| Boundary | Producers, consumers and defaults to preserve | Negative and parity fixtures |
| --- | --- | --- |
| Seat snapshot | The live MCP binding versus the receipt-free `viewerReadTools` (`src/lib/mcp/bindings.ts:10581–10599`), the observer wrapper (`src/lib/mcp/observer/tools.ts:27`), voice (`src/lib/voiceCompanion/boardReads.ts:186`, `src/lib/voiceCompanion/readSchemas.ts:25`), and the ordinary, full, seat-text and linked paths. Voice and observer keep their existing shape. Only the private seat binding can serve the new data. | For each path and transport try a different project, an alias collision, a foreign conversation, a forged path or proof, a deputy, pending, revoked, the same key after revocation, mixed flags, a stale cursor, a changed transcript identity and a revocation during an await. Reject unauthorized sections before serialization or replay. No fallback may reveal data the old caller could not read. Keyed, unkeyed, cached, direct and legacy responses all need tests. |
| Rotation and wakes | Both handoff headers, custom or legacy and current mandates, restart and the last-readable fallback. `src/lib/monitor/seatTickController.ts:1870–1956`, `src/lib/monitor/report.ts:426–494` and `src/lib/monitor/seatTick.ts:2456–2475`, `2652` distinguish rendering, reservation and credit. Persisted state is decoded in `src/lib/monitor/seatTickState.ts:148`, `420` and checked by `src/lib/monitor/seatTickAccounting.ts:146`, `177`. | Verify lost, delayed, duplicated, urgent, overflow and catch-up deliveries. Carry the stop, scope, unread sources, work cap, debt and exact outcome keys through retries. Never acknowledge omitted rows. A fresh epoch or missing state gets a complete safe baseline. |

## Parity and measurement

Compare old and new decisions under the same fixtures, including:

- later overrides;
- missing orders;
- a late commit;
- stale links;
- oversized histories;
- a task inherited by a child;
- an unresolved write.

Keep the old path for an absent capability, older clients, custom prompts and
recovery.

The size targets are at most 16k tokens in total for a normal takeover,
fallbacks and any added definitions included, and a median improvement of at
least 20k against the old reads on the same scenarios. The experiment is
rejected if missing facts demand so many expansions that it misses the gain. It
claims nothing about latency.
