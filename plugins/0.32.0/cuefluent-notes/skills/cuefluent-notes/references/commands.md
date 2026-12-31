# Tools, commands and recovery

## Direct note tools

`cuefluent_projects` lists configured projects with their destination and saving
mode. `cuefluent_list_notes(projectId, directory?, cursor?, limit?)` browses one
directory with bounded pagination; it reads no content and grants no overwrite
authority. `cuefluent_read_note(projectId, target, start?, maxBytes?, expectedHash?)`
without `start` and `maxBytes` returns the whole note with its whole-file `hash`
when the serialized result fits 48 KiB. Otherwise it returns bounded UTF-8 ranges.
`maxBytes` can request up to 48 KiB of note bytes, but every returned result,
including JSON escaping and its other fields, must fit 48 KiB. Follow the returned
`next` offset and pass the first `hash` as `expectedHash` on every later range, so
a changed file is refused (`DIRECT_NOTE_CONFLICT`) rather than read inconsistently.
Name notes and folders exactly as a listing returns them; a case or normalization
variant of an existing name is refused (`WORKSPACE_TARGET_ALIAS`).

`cuefluent_check_notes(projectId, target?, cursor?)` reports metadata and alias
findings for the project's ordinary notes, or for one note with `target`; see
[checking notes](notes.md#checking-notes). It is read-only: it writes no note,
creates no private state, starts no run and repairs nothing. A result is
`checked`, `absent` for a missing `target`, or `unconfigured`. Each page fits
48 KiB; pass the returned `next` as `cursor` for the following page of a project
check. One note is a single page, so `cursor` is refused with `target`. Every
page reads the notes again, and a cursor is refused once any of them changed
(`WORKSPACE_LIST_CHANGED`): start again without one.
The same check runs from the [package CLI](setup.md#fallback-the-cli) as
`check --project <id>`, with either `--target <path>` or `--cursor <cursor>`,
and prints the same result as JSON.

### Review my notes

`cuefluent_review_library` takes a `projectId`. It returns `unconfigured` when
there is no store. A successful `reviewed` page includes ordinary notes even
when they have no findings. It never reserves a run. Both clients and the
package CLI accept the same JSON. For the CLI, pass an absolute path to a
private request file with `review-library --request /absolute/private/review.json`.

```json
{
  "projectId": "example-project",
  "folder": "meetings",
  "topic": "rollout"
}
```

| Optional input | Effect |
| --- | --- |
| `folder` or `targets` | Read one folder recursively or an array of exact ordinary Markdown names relative to the notes root. Use forward slashes. Omit both for the full ordinary destination. A file destination reads only that file. |
| `topic`, `id` | Match a case-insensitive substring of visible text or aliases, or an exact recognized work ID or note ID. These filter the authorized inventory. |
| `from`, `to` | Inclusive UTC dates (`YYYY-MM-DD`) for the supported header's `updated` timestamp. `selection.undated` counts otherwise matching notes missing that date. |
| `dependencies` | Set to `true` only with permission to inspect other ordinary notes in the same configured directory. They can contribute to counts without being listed. |
| `logs` | Separately opt in to protected log reference counts. Both permissions default to false. Neither can widen a file destination. |
| `archive` | [Verify archived references](#verify-archived-references) against an explicitly approved sibling folder and exact list of Markdown files. Omit to keep the archive outside the read scope. |
| `snapshot`, `decisions` | Model choices on the inspected snapshot. Omitted files stay. Repeat all filters. |
| `cursor` | Continue with the previous page's `next` and otherwise identical inputs until it is null. |

To compare two notes against one shared summary, use the returned `snapshot`
and the same scope. The following is an example of the `decisions` array.

```json
[
  { "target": "meetings/first.md", "action": "consolidate", "destination": "knowledge-base/rollout.md" },
  { "target": "meetings/second.md", "action": "consolidate", "destination": "knowledge-base/rollout.md", "retain": true }
]
```

Only `consolidate` takes a destination and optional `retain`. The other actions
are `keep`, `review` and `archive-candidate`. Each target must be in the filtered
inventory. To revise choices, resend the full list without a cursor. A change
to the settings, scope or inspected inputs invalidates the snapshot. On
`LIBRARY_REVIEW_CHANGED`, restart without a snapshot, decisions or cursor.
See [interpreting the report](notes.md#review-my-notes) and
[inspection limits](limits.md#library-review-limits).

### Verify archived references

For a directory destination, agree on the archive folder and each file
before the review. The following request reads one guide and one archived
file. Given a notes folder named `notes`, the guide is
`notes/guides/rollout.md` and the evidence is
`notes-archive/team/meetings/trial.md`.

```json
{
  "projectId": "example-project",
  "targets": ["guides/rollout.md"],
  "archive": {
    "folder": "notes-archive/team",
    "targets": ["meetings/trial.md"]
  }
}
```

Use forward slashes. Give `archive.folder` relative to the **parent of the
notes directory** and `archive.targets` relative to that folder. Only the
links and document sources in a note use `..`. For example, the guide can
link to `../../notes-archive/team/meetings/trial.md#checks` and cite
`../../notes-archive/team/meetings/trial.md` as a whole document.
Use the exact filename in the request. In a link, encode a space as
`%20` and a literal `#` in the filename as `%23`.

Repeat the same archive list in order for every page, modeled choice and
consolidation preview. Restart with a fresh review if a file changes or
permission changes. The option applies only to this request. It grants no
permission to browse siblings, move a file, repair a source, enroll a chat
or change search settings. See [archive results](notes.md#archive-results).

### Redirect or restore activity log links

Use the connector tools for one existing annual log in a directory
destination. Get permission for that year, the active note and the exact
archive copy. Pause edits to that note from preview through verification.
An ordinary save at the old path can add a new active link and prevent
automatic restoration. The operation leaves the logging preference unchanged.
For example, with identical files already in both locations, pass this to
`cuefluent_preview_log_links`.

```json
{
  "projectId": "demo",
  "year": 2026,
  "target": "meetings/trial.md",
  "archiveFolder": "notes-archive/team",
  "direction": "archive"
}
```

The preview reads the two named copies and `logs/2026.md` without
reserving a run. The archive folder is relative to the parent of the
notes directory. This example changes the writer href from
`../meetings/trial.md` to `../../notes-archive/team/./meetings/trial.md`.
Keep the literal `/./` in the link. It separates the archive folder from
the original note path without changing which file the link opens.
The result includes `saving`, a `proposal` and `changes` with `before`,
`after` and one-based `lines`. Show them all. An empty list needs no save.
Check [compatibility and limits](limits.md#activity-log-links) first.

When the user approves that exact change, repeat these arguments with
the preview's `proposal` and a fresh UUID `requestId` in
`cuefluent_relocate_log_links`. Use the same ID only to retry that exact
request. Automatic saving publishes immediately. Review mode returns
`kind: log-links`. Assemble the `changes` pieces as JSON, following
`next.draft`, `next.part` and `next.start`. Show the complete list and
offer Save, Discard or Keep pending. Use the usual
[decision tools](#review-pages-and-decisions) and the reviewed revision.
If the original has changed, preserve it, offer Discard for a pending
draft and start with a fresh preview. Never substitute an updated hash.

After saving, check the links with an authorized library review using
both `logs: true` and the exact `archive` list. Verify ordinary inbound
links, the copy's own dependencies and reader navigation separately.
The tools never copy, move or remove either file. To reverse the redirect,
make sure both identical copies are present again, then preview and approve
`direction: "restore"`. This preserves intervening log entries. Repeat
separately for each year that cites the note.

### Maintain by topic

In Claude Code or Codex, start with [a library review](#review-my-notes)
of a directory project. Call `cuefluent_maintain_topics` with the same
`projectId`, read scope, filters, permissions and returned `snapshot`.
Omit the review's `decisions` and `cursor`. Without `routes`, the tool
shows an inventory of sections. Include `protect` from the first call
for selected notes that should stay intact. To limit **reads**, narrow
the original review instead.

For example, a trial meeting can inform two guides while a follow-up
stays open. Substitute the actual snapshot, paths and section headings
from the review and inventory.

```json
{
  "projectId": "example-project",
  "snapshot": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "targets": ["meetings/trial.md", "guides/rollout.md", "tasks/approval.md"],
  "protect": ["tasks/approval.md"],
  "topics": [
    { "name": "Release", "destination": "guides/rollout.md" },
    { "name": "Recovery", "destination": "guides/recovery.md" }
  ],
  "routes": [
    { "target": "meetings/trial.md", "section": 1, "heading": "Decisions",
      "kind": "decision", "fact": "Check the rollout in one region first.",
      "topic": "Release", "query": "REL-72", "guideSection": 1, "guideHeading": "Verification" },
    { "target": "meetings/trial.md", "section": 1, "heading": "Decisions",
      "kind": "decision", "fact": "Restore the last verified configuration after a failed check.",
      "topic": "Recovery", "query": "Failed rollout", "guideSection": 1, "guideHeading": "Restore" },
    { "target": "meetings/trial.md", "section": 2, "heading": "Follow-up",
      "kind": "action", "fact": "Sam still needs to confirm the approval date." }
  ]
}
```

If only the three named files were inspected, the proposed recovery
guide has `unknown` availability. Preview the rollout edit first. To
establish that the recovery guide would be new, repeat the review with
permission to inspect the relevant directory.

- `topics` names the subjects and their relative Markdown destinations.
  Use unique names after normalization. Several subjects may share one
  exact path. An existing guide must be selected. A guide cannot also
  supply source routes in the same plan.
- Each route gives the exact selected `target`, one-based H2 `section`,
  matching `heading`, `kind` and a concise `fact`. A `decision` also needs
  the exact topic name, a lookup `query` and the intended one-based
  `guideSection` and `guideHeading`. Use one heading per destination
  position. Repeat a source section for distinct facts or lookups.
- For `action`, `conflict` or `no-change`, optionally name a topic and
  omit the three lookup and guide fields. A `no-change` route must be
  the only route for that section. Explain the reason in `fact`.

Each `previewed` page identifies the proposal. Repeat the complete
request with `cursor` set to `next` until it is null. Group chunks by
`part`, check contiguous UTF-8 byte ranges from `start` to exclusive
`end` through `totalBytes`, join each group's `content` in order and
parse each assembled JSON array once.

| Part | Contents |
| --- | --- |
| `notes` | Roles, mixed or unchanged notes, dependency counts and evidence gaps. |
| `sections` | Selected source and guide headings, aliases, optional exact answer matches, destination suggestions and zero-based indexes into `routes`. |
| `routes` | Supplied facts in input order. Decisions include the intended guide, heading comparison and competing lookups. |
| `topics` | One group per destination with its names, availability and inputs for a draft comparison. |

To regroup subjects, change a route or protect a note, repeat the full
plan without a cursor. On `LIBRARY_REVIEW_ARGUMENT`, check the selections,
headings and route fields. On `LIBRARY_REVIEW_CHANGED`, discard stale
pages and repeat the review. See [how to read the map](notes.md#maintain-by-topic)
and [topic planning limits](limits.md#topic-planning-limits).

For a group with decisions and a verified destination, pass its
`decisions`, `questions` and `evidence` to the [consolidation preview](#preview-a-consolidation)
with the original scope and snapshot. Add one complete `candidate` for
that destination, including its inspected `expectedHash` for an edit.
Keep every `retain: true` and every `protect` decision. For example,
the plan above includes `{"target":"tasks/approval.md","action":"protect"}`
in each guide's decisions. Dropping it makes that note an ordinary
selected peer again. Omit the topic plan's other fields.

### Preview a consolidation

In Claude Code or Codex, call `cuefluent_preview_consolidation` with the
same directory project, read scope, filters, permissions and `snapshot` as
`cuefluent_review_library`. Use the actual snapshot in place of the example
placeholder. Supply the complete decisions for one alternative.

```json
{
  "projectId": "example-project",
  "snapshot": "<returned review snapshot>",
  "decisions": [
    { "target": "meetings/trial.md", "action": "consolidate", "destination": "guides/rollout.md" }
  ],
  "candidate": {
    "target": "guides/rollout.md",
    "content": "# Rollout\n\n## Verification\n<!-- aliases: REL-72 -->\nSam owns the [retest](../meetings/trial.md#checks). Acceptance is pending.\n",
    "summary": "Keep the retest owner and acceptance status together.",
    "sources": [{ "type": "document", "ref": "../meetings/trial.md", "locator": "Checks" }]
  },
  "questions": [
    { "query": "REL-72", "priority": "required", "fact": "Acceptance is pending.",
      "expected": { "target": "guides/rollout.md", "section": 1, "heading": "Verification" } },
    { "query": "REL-00", "priority": "miss" }
  ],
  "evidence": [
    { "section": 1, "target": "meetings/trial.md", "originalSection": 2,
      "heading": "Checks", "claim": "Sam owns the retest.", "required": true }
  ]
}
```

- Include one or more `consolidate` choices with the same destination.
  Use `retain: true` for a mixed original. Other choices may be `keep`,
  `review` or `protect`. The destination cannot contribute to itself.
  Only this preview accepts `protect` decisions. They keep selected
  peers in anonymous counts and omit their term and reference details.
  A protected note cannot be a contributor, destination, expected lookup
  target or evidence source.
- Supply direct-note content without a metadata header or request ID.
  A new target must be provably absent in the authorized inventory.
  For an edit, select the destination as well and include its inspected
  whole-file `expectedHash` inside `candidate`. A dependency-only scan
  cannot authorize an edit. Use relative links from the proposed file.
- For a `required` lookup or an unrelated `control`, give the expected
  selected or proposed target, one-based H2 position and exact heading.
  For an expected `miss` or a proposed retirement (`retire`), omit
  `expected`. Use the optional `fact` to record what a person must verify.
- Map each evidence claim from a proposed H2 position to an original
  selected note, one-based H2 position and heading. Optional `locator`
  gives a concise location for manual verification. Keep these comparisons
  outside the note.

Each `previewed` page includes a `proposal`, status, coverage and totals.
Repeat all arguments with `cursor` set to `next` until `next` is null.
Group `parts` by `part`. Concatenate each group's `content` in order,
checking contiguous UTF-8 byte ranges from `start` to exclusive `end`
through `totalBytes`. Parse each assembled string as JSON once.

| Part | Contents |
| --- | --- |
| `candidate`, `visible`, `additions` | Submitted proposal, visible Markdown string and citations the writer would append. |
| `questions`, `evidence` | Submitted lookups and claim mappings in order. |
| `terms` | Section owners, term groups, literal occurrences and lookup results. Join occurrences to section and term IDs within this proposal. |
| `references` | Incoming and outgoing changes and evidence checks by zero-based input index. |

To revise a candidate, choice or question, restart the comparison without
a cursor. On `LIBRARY_REVIEW_CHANGED` or `DIRECT_NOTE_CONFLICT`, discard
the prior pages, repeat the library review and reconcile the originals.
On `LIBRARY_REVIEW_ARGUMENT`, check the scope and selections. Preserve
the draft on any writer refusal. See [comparison guidance](notes.md#preview-a-consolidation)
and [bounds](limits.md#consolidation-preview-limits).

### Repair previews

`cuefluent_preview_repair(projectId, repairs, cursor?)` previews selected
[metadata repairs](notes.md#repairing-metadata). It is read-only: it writes no
note, retains no draft and starts no run. `repairs` names up to 128 notes in
order, each with its typed `operations`. The result lists every selected note as
`change`, `unchanged`, `refused` with a `code`, or `deferred`. A change has
its `summary`, its sizes, the findings that are `remaining` after it and its
complete change list as JSON text in `changes`. Each page fits 48 KiB, so a long
change list continues in pieces: follow `next` with `cursor` and concatenate the
`changes` of one note. Every page carries the same `proposal`, and a page whose
notes or selection changed is refused (`REPAIR_PROPOSAL_CHANGED`): preview again
without a cursor. The preview also runs from the package CLI as
`preview-repair --request <absolute file>`, where the file holds these arguments
as JSON.

`cuefluent_repair_notes(projectId, requestId, proposal, repairs)` applies one
previewed batch. It builds the candidates again and compares them with the cited
`proposal`; a difference (`REPAIR_PROPOSAL_CHANGED`) or a refused note
(`REPAIR_TARGET_REFUSED`) ends the call before a run or a draft exists. In review
mode the result is the review of the retained batch, with `kind` `repair` and each
note's change list in `changes` under `part` `changes`; relay the decision with
`cuefluent_save_note` or `cuefluent_skip_note` and its `revision`. In automatic
mode the batch is saved at once, and its result adds `batch`: the changed notes
with their sizes before and after, the unchanged ones and the deferred ones,
within what the result has room for.
Retry only with the same `requestId` and identical arguments; that returns the
retained review or the completed outcome without building anything, and any other
use of the id is refused (`REPAIR_REQUEST_CHANGED`). Only the latest outcome is
replayed: after another run, check and preview again. Applying a repair has no
CLI command, because its review decision is relayed through these tools.

### Create and update notes

`cuefluent_create_note(projectId, requestId, target, content, summary, sources?)` requires an
absent target. `cuefluent_update_note` takes the same fields plus the exact
inspected `expectedHash` and requires the existing target; a changed or missing
original is a conflict, and an original with a body above 128 KiB or a total size
above 192 KiB is refused before a draft is reserved (`DIRECT_NOTE_UPDATE_LIMIT`). Each request creates or updates one file
from up to 128 KiB of submitted UTF-8 content; the complete private draft with its
retained metadata is limited to 192 KiB. Each source line is limited to 64 KiB.
Report a size refusal and ask how to proceed; do not shorten, split or create a separate note to bypass it. New notes
receive identity and timestamps; updates keep theirs. The writer enforces the configured destination.
Optional `sources` contains known document descriptors for hidden metadata,
separate from the substantive body; see [source metadata](notes.md#source-metadata).
The same argument is available to queued `draft_note`. A source outside that
contract, or content that adds a hidden HTML comment, is refused before a draft
is reserved. Source additions preserve
existing descriptions and are bound to the complete retained draft and review
revision, while the Markdown preview omits metadata. Review returns paged `sourceContent`
separately; show it alongside the body before approval. Source object key order
does not change a direct request's identity. Each queued draft revision starts
from the original and retains its sources. Resubmit all intended additions
on each revision. Repeated source bytes
count toward the cumulative 128 KiB submission budget. Queued reads use at most
8 KiB per range within a cumulative 64 KiB response budget. Replacing an existing
note with complete content requires reading the entire original; otherwise the
queued drafter must use exact edits that preserve unread content. If the budget
prevents an update, leave the run unfinished and report the limit; do not create
a separate note to bypass it.

`requestId` is a fresh UUID per request. The same id with identical arguments
replays the retained draft or the latest completed outcome after a lost response;
the same id with different content or sources is refused (`DIRECT_NOTE_REQUEST_CHANGED`), so a
revised draft needs the user's Discard and a fresh id. Only the latest completed
result is retained: after an intervening run, a retry can meet a target conflict
and must read the existing note instead of assuming the earlier save failed.
Direct notes share the project's single pending-run slot with queued processing;
a `busy` result names no other run and never authorizes replacing it. A complete
retained direct draft is recovered after interruption without resubmitting
content; incomplete drafting needs the original request.

## Review pages and decisions

A review-mode create or update, and `cuefluent_review_note(projectId, runId,
draft?, start?)`, return a page for a direct note or a queued run, or the latest
completed outcome for that `runId`. `cuefluent_review_note` is read-only and
works from any connection or chat.

A page has `state` (`review`, `interrupted`, `running`, or a completed outcome
state such as `saved` or `skipped`), `projectId`, `runId`, `kind` (`direct`,
`chat`, `project`, `repair` or `log-links`), `phase`, `revision`, `draftCount`, `savedCount`, `choices`,
`drafts[]`, `next`, `warnings` (at most 16, with `warningsTruncated`). `revision`
is the immutable 64-hexadecimal identity of the reviewed set: run id, pinned
destination and preferences, whether the set is published, and every draft's
target, original hash, content hash and size; a partly done save does not change
it. Each draft entry has `index`, `target` (absolute path), `summary`, `heading`,
`expectedHash` (null for a new note), `hash` (the complete retained draft, not the
preview), `saved`, `totalBytes`, `start`, `end`, `next` and `content`. Pages are
bounded at 48 KiB of serialized JSON: when `next` is not null, call again with
`draft: next.draft` and `start: next.start` until it is null, concatenating the
byte pieces of one draft in order. Show the complete set; never truncate,
summarize or raise limits.

`choices` is the exact wording to offer, through the client's question UI or in
plain text when no question tool is available. A pending review set offers `Save`, then
`Discard` (direct) or `Skip draft; keep input` (queued), then `Keep pending`. A run
whose notes are all saved offers `Finish` and `Keep pending`. A run interrupted
while drafting offers `Discard` or `Skip; keep input`, and `Keep pending`; a direct
run whose retained draft is complete adds `Restore draft` first in review mode, or
`Save` in automatic mode.

`cuefluent_save_note(projectId, runId, revision)` relays `Save`, `Finish` and
`Restore draft`. `Restore draft` only restores the preview and returns a page to
show again. A direct draft saves in the call and returns its path. A queued set
starts the save in the separate worker and returns `running` with `started: true`;
`started: false` means a worker already owned the run and the decision did not
start, so read `status` and review again once the run waits. Repeating the call
with the same `revision` retries an interrupted approved save, including one that
stopped during cleanup; an automatic run finishes the same way without a model.
`cuefluent_skip_note(projectId, runId, revision)` relays `Discard`, which clears a
direct draft and changes no note, or `Skip draft; keep input` and `Skip; keep
input`, which release queued drafts while the selected input stays queued and
saved notes stay, so the next `process` may propose the same notes again. When
every save is durable and only cleanup remains, either tool finishes that cleanup,
which consumes the handled input. `Keep pending` makes no call; silence,
cancellation or an unanswered question also leave the draft pending.

Both tools relay the user's decision only. `REVIEW_REVISION_STALE`: the set changed
after review; review, show and ask again, never reusing an earlier answer.
`REVIEW_RUN_CHANGED`: the run is neither pending nor the latest outcome; read
`status`. `REVIEW_ARGUMENT`: an invalid page position or decision argument;
nothing changed.

## Native commands

Direct native commands are `/cuefluent-notes:cuefluent-notes <action>` in Claude
Code and the selected `$cuefluent-notes` skill with exactly `<action>` in Codex.
Mentioning a command in prose executes nothing. In Claude Code the command hook
runs the action; its context carries either `Cuefluent Notes result: ...` or
`Cuefluent Notes invocation: <handle>`, which `cuefluent_invocation` reads
(polling never starts work, and a later command replaces the chat's handle). In
Codex `cuefluent_control({ action })` binds the native current turn and selected
skill itself; model-supplied chat ids and paths are rejected. If delivery stops
before an outcome is recorded, read `status` and issue a new typed command.

`track` follows this chat and collects the completed exchanges already present;
repeating it catches up from the retained position, and tracking after an untracked
interval includes that interval. `untrack` stops collection immediately, attempts
one final catch-up (which can stay pending when the source is unavailable), keeps
already-queued input, and records an opt-out that survives cleanup and automatic
mode. Hooks record bounded metadata and schedule a plain Node synchronizer that
never calls a model or writes notes; a stopped host preserves pending state, and
no OS service is installed. Native transcripts are never changed.

`process` selects this chat's queued input; `process project` includes every
queue the project owns, including untracked chats, after catching up each tracked
chat. One unavailable source is a warning while other input stays eligible. Each
run freezes a context-sized selection; later arrivals and input beyond the budget
wait for another command, and oversized exchanges progress in ordered parts
without truncating prompts, replies or tool arguments. Review mode prepares
private drafts shown through `cuefluent_review_note`; automatic saving writes
after the explicit command. A nothing-useful result consumes its selected input
without a note; failed drafting or saving preserves affected input. One run or
review set is pending per project, a second command reports it, and `accepted`
or `running` is not completion. After an interruption, the command that started
the run resumes its drafting or automatic saving: `process project` for a project
run, `process` from the same chat for a chat run; another chat's `process` only
reports the pending run. Typed `save` resumes an interrupted approved save (phase
`saving`); typed `skip` releases inactive failed or conflicted work, keeping
selected input and saved notes. While a review set is pending both return the
pending review status so the drafts can be shown and the question asked. Once
every note is saved, typed `skip` finishes the remaining cleanup in either
saving mode and consumes the handled input; typed `save` does so in review mode,
while in automatic mode it only reports the run, which the matching `process`
command above or the `Finish` decision completes. A save refused because a note changed after review leaves a
conflict warning on the run; `Discard` or `Skip draft; keep input` releases it
for a fresh draft, and `Save` succeeds again only once the note is back to its
reviewed original.

A file changed after it was read is a conflict. A new target that was never read
is expected to be absent. Preserve user edits, changed parents and unexpected
files; never refresh hashes, choose another lock directory, delete state or force
replacement. Inspect `status`, decide whether to resume or skip, and let a new run
read the current notes afresh.

## Status

`status` (typed, `cuefluent_status(projectId)` or the CLI) is read-only. `state` is
`running` while a worker holds the project, `review` while a draft set awaits a
decision, and `idle` otherwise. `idle` does not mean no pending work: a run that
stopped between phases stays in `run` with `active: false`, `phase`, `kind`,
`selected` and `saved` counts, `drafts`, `savedPaths`, `warnings` and a
`recovery` sentence naming the action that continues or releases it (repeat
`process`, relay `Save` or `Finish`, relay `Discard` or `Skip; keep input`, or
retry a direct request with its `requestId`). `latest` is the most recent
completed result; `settings` and `counts` describe the project. `pendingSources`
means source synchronization is unresolved, not that conversation was queued.
Counts are bounded snapshots and an incomplete or unknown count is not zero. The
`revision` a decision cites comes only from review pages. Status repairs no logs,
retries no synchronization and starts no model.

## Error reports

A failed tool call returns its stable `error` code, a plain-language `message`, a
`recovery` step and bounded `diagnostics` (runtime version, platform, architecture,
stage, client and package version when known, and the codes of nested causes) in
both the text result and `structuredContent`. Guidance comes from one short table
of user-facing codes; any other code receives the generic entry rather than its
exception message, stack, path, arguments or environment values. A retained
invocation with `state: failed` receives the same guidance when read. Fatal
framing or queue limits close the connector; reconnect and read `status` before
retrying a mutation.

Status and processing results may include `warningDetails` (at most 16, within the
response bound): fixed explanations for code-only warnings with the `scope` they
belong to. `status` and `run` warnings describe current work and carry its
recovery; `latest` and `result` warnings belong to a completed run and say that no
retry is needed. Details never turn a successful read into an error, and the
original warnings stay intact when details are omitted for space. Explain the
failure and next step, keep the code for support, and do not treat an error as
proof that no earlier write succeeded: inspect `status` before retrying a
mutation. Connector startup failures are covered in
[limits](limits.md#startup).
