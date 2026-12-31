<!-- agent-guidance-sync:generated:v1 source=".agents/guide.md" target=".github/copilot-instructions.md" -->

# Cuefluent Notes

Instructions for coding agents working in this repository. Cuefluent Notes is a
Claude Code and Codex plugin that saves assistant-prepared Markdown notes and
processes explicitly tracked chats. `SKILL.md` and `references/` specify the
user-facing behavior: commands, setup, notes, metadata, storage, distribution,
and verification limits. Read the file that covers a behavior before changing
it.

## Commands

Node 26.12.1 or a later 26.x release is required (`.node-version`, `engines`).
Run `node --version` in the shell that runs the tests. The CLI rejects unsupported
versions with `NODE_VERSION_UNSUPPORTED` before loading storage modules. Tests
that import storage directly still require the supported runtime and can fail
with `GATE_UNSUPPORTED_RUNTIME` or `PRIVATE_ACCESS_UNVERIFIED` on older builds.

```sh
npm ci --ignore-scripts
npm test                           # complete suite
node --test test/<name>.test.mjs   # one file while iterating
npm run check:examples             # validates examples/ with the note parser
npm run check:guidance             # generated guidance matches its source
node tools/packaging.mjs build /absolute/new-dir   # new directory outside the checkout
```

There is no linter, formatter, or type checker.

## Definition of done

- Changes confined to guidance (`.agents/` and its generated outputs),
  marketplace catalogs and their tests, release receipts, or published
  snapshots (the allowlist in `tools/ci-plan.mjs`): `npm run check:guidance`
  and `node --test test/marketplace.test.mjs` pass. For such pull requests to
  `main`, CI runs only these checks after confirming full-check evidence for
  the base.
- Any other change: the complete `npm test` and `npm run check:examples` pass.
  CI runs both on Linux, macOS, and Windows. A change to `packaging/`,
  `tools/packaging.mjs`, `tools/install.mjs`, or dependencies also needs a
  fresh candidate build.
- A change to user-visible behavior or limits updates `SKILL.md` or
  `references/` in the same change.
- A new runtime module is listed in `packaging/plugin/source-files.json`; the build
  rejects unlisted relative imports.
- A dependency change pins an exact version after checking the current release
  and updates `package-lock.json`. The build enforces this only for runtime
  dependencies: it refuses an unpinned runtime dependency and a runtime package
  without license files.

## Repository layout

- `plugins/` and `claude/` hold published release snapshots. They are tracked
  but excluded from ordinary searches by `.gitignore`. Their bytes are
  immutable; `test/marketplace.test.mjs` checks them against pinned receipts.
- `.agents/plugins/marketplace.json` (Codex) and
  `.claude-plugin/marketplace.json` (Claude) each select a published snapshot;
  both select the same version.
- `packaging/plugin/` holds client descriptors and `source-files.json`, the list of
  shipped `src/` modules. `packaging/releases/<version>/build.json` holds
  published checksums.
- `tools/` holds build, CI, and release tooling. None of it ships in a
  plugin, but `tools/install.mjs` and `tools/packaging.mjs` also ship as the
  standalone tools archive and import only Node built-ins.
- [Publishing](/.agents/publishing.md) is the maintainer procedure for builds,
  snapshots, CI evidence, and release preparation.
- `AGENTS.md` and `.github/copilot-instructions.md` are generated from
  `.agents/guide.md`. Several Copilot features read only the Copilot copy.

## Product invariants

- Installing the plugin, trusting its hooks, developing it, discussing a
  command, or reading notes authorizes no saving, tracking, or processing.
- A new project defaults to tracking `manual` and saving `review`. Activity
  logging defaults to on for a directory destination and stays off for a
  single-file destination. Metadata defaults to compact (`expandedMetadata: false`);
  expanded YAML requires an explicit opt-in. These preferences are independent. Preserve
  explicit opt-outs and loaded settings. Tracking `auto` enrolls eligible existing
  and new native chats at their first prompt after it is enabled, excluding earlier
  history and exchanges already underway during setup. Claude forks with an unverified
  inherited boundary remain pending. Processing is always explicit. An explicit untrack
  survives cleanup and `auto` tracking; read-only requests and opt-outs take
  priority.
- Bind tracking and processing commands from native current-chat and
  invocation context. Cwd, the newest transcript, an agent-supplied identity,
  and ordinary command mentions are not identity evidence. A save or skip
  decision on a reviewed draft set cites the run and the immutable revision of
  the pages that showed it; the backend checks content identity, destination
  state and concurrency, and the assistant is responsible for having asked the
  user. Synchronous hooks
  may dispatch bounded native metadata but never scan transcripts, call models,
  write notes, block prompts, or ask to continue. Unconfigured and ineligible
  automatic ingress makes zero filesystem writes.
- Direct notes save explicitly requested assistant-authored content to a chosen
  configured destination under its saving mode. They claim no native chat
  provenance, enroll no chat, and select no queue input.
- Collect complete chronological exchanges: prompts, assistant text, and tool
  arguments as ordered parts. Clip tool output only with an explicit notice.
  EOF or Stop does not prove every row persisted; keep durable late-output
  reconciliation and retries that need no further prompt.
- One owner per native chat, assigned to the nearest configured project at
  first binding and stable thereafter. One pending run per project. Validate
  whole settings documents and reject unsupported schema versions. Refuse
  changes that orphan work or redirect a pending run's destination or saving
  mode. Pin logging and metadata-format preferences per run.
- Queued processing runs in a separate untracked session with only bounded
  note reads and private draft tools: no shell, network, tracking, or note-save
  capability, with hooks and unrelated plugins effectively disabled.
- Preserve exact inspected hashes, root and parent identities, source
  checkpoints, and journal state. Never refresh a hash to bypass a conflict,
  discard queued input, break a live lock by age, or choose a new lock
  directory to evade an owner. Use OS-owned liveness and attempt fencing. Keep
  mutation gates short so collection continues during model work and review.
- Note writes go through the safe writer under the store-wide writer gate,
  which also serializes overlapping folder and file routes. A new target must
  be absent. An update requires the exact inspected whole-file hash and
  preserves useful content, metadata, aliases, and manual edits; reconcile
  conflicts instead of forcing an old draft over changed content. Saving
  writes the exact approved draft bytes. Stage under names ending in `.tmp`,
  never `.md`. A save with no useful change leaves the note's bytes and
  timestamps unchanged. A metadata repair is the one save that removes or
  replaces selected header fields, sources and aliases; it uses the same
  inspected hash and writer. Cleanup removes successfully handled private input
  and completed drafts, never notes or native transcripts.
- A metadata repair is explicit and typed. Check and preview write nothing and
  reserve no run. A repair applies only the previewed batch whose proposal it
  cites, under the project's saving mode. It changes a header and alias comments
  only: every other byte, the note identity, both timestamps and the writer
  version stay, the header keeps its layout, and no activity is logged. No
  ordinary note request can become a repair.

## Runtime and storage

- `src/core/` holds settings, ownership, run transitions, and validation, and
  performs no I/O.
  It validates complete loaded state and freezes independent snapshots.
- `src/storage/` owns private paths, bounded reads, atomic publication, gates,
  queues, and attempts, independent of client transcript shapes and models.
  Metadata contains no conversation; only queue files hold selected
  conversation.
- Client adapters resolve native identity and normalize main-conversation rows.
  Commands are recognized from invocation evidence, not prose. Resume, fork,
  and compaction preserve source identity.
- Synchronization appends durable complete records before advancing its source
  checkpoint, and processing consumes nothing until that checkpoint is durable.
  Exact retained records may deduplicate an interrupted append; conflicting
  data or a malformed complete line is an error. Repair a torn tail only from
  verified uncommitted source, preserving ordinary conversation bytes.
- Processing freezes selected record identities, hashes, and context-sized
  ranges, not a whole live queue hash. New appends survive cleanup. Completed
  drafts are reused on retry, and a durable saved outcome authorizes cleanup
  without redrafting. Skip preserves selected input and written notes unless
  saving is durably complete and only cleanup remains.
- Private stores live on a supported local filesystem outside repositories and
  note destinations. Validate links, hard links, ownership, parent identities,
  and macOS and Windows ACLs; refuse unverifiable locations. Read and status
  operations never create a store, gate, transcript registration, or model
  session.
- Gates use Node's built-in `node:sqlite`; add no SQLite dependency. Gate
  files are persistent rendezvous paths, not data. Reach them only
  through `src/storage/gates.mjs` and its process-wide registry; never unlink,
  replace, hash, or open them with generic file helpers. Closing another
  descriptor for the same inode in that process can release its POSIX locks.
  Worker threads never acquire gates. A missing, corrupt, or replaced gate is
  an error, never a stale owner.
- Acquire short gates in settings, project, writer order. The worker process
  holds its project worker gate for the whole attempt and acquires it before
  publishing an active attempt. Every draft, save, and cleanup publication
  rechecks the current run and attempt under the same short gates. Parent death
  before activation releases the unstarted worker; a detached active worker
  may finish and publish a truthful result.
- A metadata repair is a direct run whose scope names the proposal it applies.
  Its candidates come only from the constructor in `src/notes/repair.mjs`,
  which preview and repair share, and are held to the repair contract before
  admission. Such a run pins no log series and records no log event.
- Activity log link maintenance is a separate direct run. Bind one existing
  annual log, one active note and its byte-identical sibling archive copy
  to the approved preview. Only the selected writer hrefs may change.
  Recheck evidence before publishing and on every unapplied retry. Preserve
  the historical label and event, create no log entry and never move files.
  Archive pointers in log queries grant no read or write authority.
- The latest result holds run and project identifiers, status, paths, counts,
  and warnings, plus the request hash for a direct note. It never authorizes
  writes and contains no conversation or input receipts. Runtime failures
  preserve queue data, pending state, and manual note edits.
- Give every new failure a stable `code` through the module's existing error
  helper, usually `fail()` from `src/core/errors.mjs`. Error messages never
  include conversation content. User-facing codes are explained by the short
  table in `src/diagnostics.mjs`, grouped by the recovery they share; every
  other code receives the generic entry, and a test checks that each table code
  is still raised.

## Notes and examples

- Portable notes use a topic H1 and visible H2 sections. Preserve existing
  plain notes, aliases, identity, creation timestamps, sources, and unfamiliar
  metadata. Only a metadata repair removes or replaces what its typed
  operations select. Leave unsupported metadata exactly unchanged and report
  malformed metadata instead of repairing it. The schema-1 note format is independent of
  the plugin version.
- Newly authored visible bodies contain substantive content only. Supplied
  document sources use the separate `sources` argument with a closed field set:
  a portable reference, an optional concise locator and an optional version.
  Omit hashes, capture details and note-production bookkeeping; never move them
  to another field, the body or a comment. Newly authored content adds no hidden
  comment other than search aliases, which remain hidden section comments.
  Preserve meaningful attribution, occurrence dates, decisions and uncertainty
  in prose. Do not silently relocate existing user-written references or add
  private paths to portable notes.
- Honor explicit file destinations and update a matching existing note in
  place. Otherwise route new notes by purpose to `meetings/`, `tasks/`,
  `knowledge-base/`, `decisions/`, or the notes root. `logs/` is reserved from
  ordinary drafts even when logging is off; preserve existing content there.
- Activity logging is directory-only and best effort. Setup records an IANA
  timezone, defaulting to the system timezone for a new series; existing series
  keep theirs. Writer-managed annual logs share series identity and timezone,
  start with a nonempty About section, and get one entry per note that an
  ordinary save changed; a metadata repair adds none.
  Retry details stay in the current run. A log failure never blocks successful
  cleanup or reserves a project after completion.
- Log entries only locate notes; the assistant reads a note before making
  claims about it.
- Validate output against the supported Cuefluent parser and a versioned
  compatibility profile before saving. Never truncate content, raise app safety
  limits, or invent provenance to pass validation; preserve an over-limit draft
  and its input.
- `SKILL.md`, `README.md`, `LICENSE.md`, and the references named in
  `REFERENCES` in `tools/packaging.mjs` ship in each plugin, so repository build
  and release instructions stay out of them. A new reference ships only after
  it is added to `REFERENCES`.

## Distribution and releases

- Packages are built from current source and those explicit lists, without
  tests, tooling, or repository guidance. Each client package includes its
  runtime dependency closure and license notices.
- The source version in `package.json` is separate from published releases.
  Root `release.json` records only the historical 0.15.1 release. Published
  snapshots, checksums, tags, and release assets are immutable; changes ship
  as a new version. Guidance-only changes need no release.
- Builds write only to a new output directory outside the checkout and refuse
  to overwrite. An inventory proves internal consistency, not provenance;
  release authenticity depends on trusted checksums and an official
  publication.
- Verify a new receipt pin against the published release before adding it.

## Security and privacy

- Credentials, real notes, conversation data, and private configuration never
  enter this checkout, including ignored paths. Tests, fixtures, and examples
  use synthetic data in disposable locations.
- Install with `npm ci --ignore-scripts`. The builder runs no package scripts
  and verifies each runtime dependency tarball against its lockfile integrity.
- GitHub Actions are pinned to full commit SHAs with minimal job permissions.
  Third-party client downloads stay out of artifact-producing jobs.
- Client checks use disposable profiles. Never read or copy credentials into
  fixtures, or change authentication, installed plugins, capture settings, or
  trust as a side effect. Fixtures never inherit user hooks or Git
  configuration.

## Tests and verification

- Exercise observable failure cases: concurrent writers, interruption, crash
  boundaries, stale attempts, path replacement, malformed or torn records, and
  preserved manual edits. Do not add tests that only assert documentation
  wording.
- Keep fixtures and test discovery portable across Windows, macOS, and Linux.
  Windows privacy requires ACL verification; chmod is not evidence. Keep native
  client tests separate from deterministic tests.
- Passing tests do not establish other operating systems, reboot recovery,
  desktop command rendering, live hook activation, native processing isolation,
  or Cuefluent search ranking. Native CLI envelopes do not prove production
  adapters, and per-file validation does not prove admission into a full app
  corpus. A run covers only its own platform and commit;
  `references/limits.md` states supported behavior and limits.

## Conventions

- Conventional Commits, with branches named `<type>/<short-kebab-description>`.
  Keep unrelated changes separate.
- Edit sources, never published snapshots or build output.
- Edit `AGENTS.md` content only in `.agents/guide.md`, then run
  `npm run guidance:sync` and commit the source with both outputs.
  `npm run check:guidance` fails when an output drifts from its source; it does
  not check links or facts. Use root-relative links (`/path`) so both outputs
  resolve, and keep `AGENTS.md` under 32 KiB, the default Codex instruction
  limit.
- Do not add a `CLAUDE.md`. By default, Claude Code skips `AGENTS.md` when a
  `CLAUDE.md`, `.claude/CLAUDE.md`, or `CLAUDE.local.md` exists in the working
  directory or any parent. To keep a personal `CLAUDE.local.md`, set Claude
  Code's Project instructions setting to `claude-md-and-agents-md`.
