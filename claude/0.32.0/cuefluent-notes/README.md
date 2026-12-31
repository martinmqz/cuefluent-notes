# Cuefluent Notes

A Claude Code and Codex plugin that reviews your note library, saves Markdown
notes your assistant prepares at your request, and tracks chats for explicit
processing in a separate session.

## Install

Claude Code:

```text
claude plugin marketplace add martinmqz/cuefluent-notes
claude plugin install cuefluent-notes@cuefluent
```

Codex: add this repository as a plugin marketplace (`.agents/plugins/marketplace.json`)
and install `cuefluent-notes` from the `cuefluent` marketplace through the client's
plugin flow.

Installation registers the plugin and asks about hook trust. It configures no
project, starts no tracking and changes no client authentication. Node.js 26.12.1
or a newer Node 26 patch must be the Node the client launches; see
[requirements and limits](skills/cuefluent-notes/references/limits.md).

## Quick start

1. Open a chat in your project and ask: "Set up Cuefluent Notes for this project."
   The assistant proposes the project root, notes destination, tracking, saving
   and activity logging, and calls `cuefluent_setup` once you agree.
2. Ask for a note: "Use Cuefluent to save the meeting details above as a note."
   With review saving the assistant shows the complete draft and asks you to save,
   discard or keep it pending; with automatic saving it links the saved note.
3. To collect a chat: `/cuefluent-notes:cuefluent-notes track` in Claude Code, or
   select `$cuefluent-notes` and type `track` in Codex. Later, `process` drafts
   notes from the queue, and `status` is read-only.
4. To look over existing notes: "Check these notes for metadata problems." A check
   is read-only. A metadata repair is previewed first, changes only headers and
   alias comments, and is applied only when you ask.
5. Ask **"Review my notes from the last project. Which answers should I
   keep searchable?"** The [read-only review](skills/cuefluent-notes/references/notes.md#review-my-notes)
   identifies overlapping notes and traces links. Then ask **"Preview a
   handoff. Would the release ID still lead to the right answer?"**
   [Compare a new summary with an edit](skills/cuefluent-notes/references/notes.md#preview-a-consolidation)
   to spot missing aliases, competing answers and broken evidence links.
   The preview leaves your files and desktop Library unchanged. Check the
   actual result order in Cuefluent.
6. Ask **"Maintain these notes by topic. Which decisions belong in our
   rollout and recovery guides? Keep open work visible."**
   [Maintain by topic](skills/cuefluent-notes/references/notes.md#maintain-by-topic) maps individual
   decisions to guides, even when they share a meeting section. You can
   adjust the map and compare drafts without changing any files.
7. To verify archived evidence, ask **"Check the links and sources in my
   rollout guide against `trial.md` in the sibling `notes-archive` folder."**
   [Archive verification](skills/cuefluent-notes/references/commands.md#verify-archived-references)
   reads only the archived files you approve. They stay outside the search
   model. No file moves or changes.
8. If the activity log points to a note you plan to archive, keep identical
   copies in both locations and ask **"Preview redirecting the 2026 log
   links for meetings/trial.md to notes-archive/team."** Upgrade every
   writer to 0.31.0 or later first. [Log link maintenance](skills/cuefluent-notes/references/commands.md#redirect-or-restore-activity-log-links)
   can update or restore approved links while preserving the event history.

Automatic tracking includes existing and new chats from their next prompt after
it is enabled. Earlier history stays excluded, and explicit untrack opt-outs remain.
Processing is always explicit. Claude forks whose inherited history cannot be
verified stay pending; see [native collection limits](skills/cuefluent-notes/references/limits.md#native-clients-and-collection).

Defaults are manual tracking, review saving and activity logging on for directory
destinations, where `logs/YYYY.md` records successful note changes; a metadata
repair is not logged. Repeat setup to
change a choice; only the choices you name change. If the connector tools are
unavailable, [setup](skills/cuefluent-notes/references/setup.md#fallback-the-cli) has the command-line
fallback.

## Data handling

Queues and draft bytes live in a private store outside repositories and notes;
original transcripts are never deleted, and successful saves consume only the
selected queue records. Existing notes are updated only under the writer's hash
and conflict rules, so manual edits are preserved. See
[setup](skills/cuefluent-notes/references/setup.md#private-location) for the store's location,
[notes](skills/cuefluent-notes/references/notes.md) for the note format and
[commands](skills/cuefluent-notes/references/commands.md) for the tools and commands.

## Source development

```sh
npm ci --ignore-scripts
npm run check:guidance
npm test
```

The runtime is in `src/`, synthetic tests in `test/`, and distribution sources in
`packaging/plugin/`. Maintainer build and release instructions live in
`.agents/publishing.md`. Building a candidate publishes nothing and changes no
immutable release snapshot.
