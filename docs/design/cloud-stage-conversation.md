# A cloud stage's conversation

A stage that runs in Claude Cloud or Codex Cloud has no transcript on this
machine. Its window reads the newest steps from the provider while it is open
and draws them in the feed every local conversation uses. It is read-only, and
nothing it reads is stored.

## The parts

| Part | What it does |
| --- | --- |
| `CloudStageClient.readTranscript({ before, limit })` | One page, newest first, per call. Claude reads the session's events. Codex uses `thread/read`, `thread/turns/list` and `thread/items/list`, and never `thread/resume`, `turn/*` or `command/exec`. |
| `src/lib/pipelines/cloudTranscript.ts` | Finds the attempt and the account that submitted it, limits the reads, redacts every string and turns provider rows into the lines `feed/parse.ts` already reads. |
| `GET /api/pipelines/[id]/transcript` | `stageId`, `attempt`, `limit` (1 to 100), `before`. The member gate treats it as a raw transcript, like `/api/log`. |
| `src/hooks/useCloudTail.ts` | Rhythm, catch-up, back-off and scroll back, as a `LogTailState`. |
| `LogFeed`'s `tail` prop | Draws supplied lines: no file tail, authorship lookup, runtime session or local file link. |
| `CloudStageConversation.tsx` | The window, opened from the Stages window and the lane's screen. |

## Rules

- **Reads happen only while the window is open and the page is visible.** Claude
  every 5 seconds, Codex every 15. A page opens with 100 steps and refreshes
  with 20 or 30. A Codex refresh reaches back, over at most five pages, to every
  command the window still shows as running, because Codex reports its end on
  the same item. One that lies further back is marked.
- **A history read is a read.** Hiding the page cancels it, a refusal is shown
  with the time it may be repeated, and a changed login ends it.
- **The last read follows the end.** The reply's `live` is judged from the
  attempt before the provider is asked, so a reply with `live: false` holds
  every step and is the last one asked for. It never shares a request that
  began while the stage was running.
- **A gap is marked.** When the newest page does not meet the known steps, up to
  five pages are read. If they still do not meet, a system row says so. Pages
  that overlap keep each step once, in its newest form.
- **A window holds at most 1,000 steps and 8 million characters.** At the end of
  the feed the oldest steps go, back to a point the provider can continue from,
  and load again on the way back. Further back the newest go, a system row says
  so, refreshes stop, and the end is read afresh when the reader returns to it.
  The parsed feed goes with the window; it takes no place in the local pool.
- **A continuation leaves sealed.** It is the provider's own text and comes back
  in an address, so it is encrypted for its task with a key that lives as long
  as the process. After a restart an open window says that earlier steps need it
  to be opened again.
- **Two reads at once per process**, identical ones shared. A reply is at most
  16 MB; a larger page is asked for again with a quarter of the steps.
- **A 429 rests the whole account** for its `Retry-After`, however long, or 60
  seconds; of two at once the later deadline holds. A Codex RPC refused with
  429 or `rateLimitExceeded` counts as one. Other
  failures double the window's wait up to 60 seconds. Neither touches the
  attempt's record, so the engine's own failure count is unaffected. The rest is
  kept in memory: after a restart one request finds out again.
- **A changed login is refused.** The principal recorded at submission is
  compared before the session is read. For Claude it names the organization, so
  the submission journal also keeps a digest of the user (`login`). The login is
  read once: the one that was checked is the one that asks and the one removed
  from the answer. Attempts recorded before those fields existed are read under
  the recorded account, and the provider decides.
- **Redaction precedes the line.** The transport removes its own token,
  organization and account ids, then the shared redactors run over each string.
  A field named like a secret, or like an account or organization id, loses its
  whole value whatever its shape, also in JSON a tool printed. Time fields must
  parse as a time. Claude's part, receipt and export tokens are removed from the
  text; the engine matches them on the events themselves.
  Runs of 300 or more encoded characters are replaced by their length: nobody
  reads them, and the credential patterns are quadratic in them.
- **Stage input is a system row.** What a provider row claims about its author is
  dropped in conversion.

## Not shown

Pictures, the steps of subagents, and text while it is being written. The window
cannot be docked in the board, is not searched, and sends nothing to the agent.
