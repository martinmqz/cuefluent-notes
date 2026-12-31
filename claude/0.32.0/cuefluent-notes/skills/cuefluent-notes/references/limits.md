# Requirements and limits

## Requirements

Node.js 26.12.1 or a newer Node 26 patch, and a supported authenticated native
client: Claude Code (stable 2.x from 2.1.307) or Codex CLI 0.163.0. Each client
package contains the runtime, its exact production dependency closure, license
notices, the skill and these references, the native manifest, MCP descriptor and
hooks; an installed package needs no npm, source checkout or Cuefluent app.
Register the package through the client's plugin flow and trust its hooks only if
desired; neither configures a project or starts tracking. The connector, hooks and
workers of one installation use the same package and private store; restart the
client after changing either. Published releases and their checksums are
immutable.

## Startup

The connector and hooks run `node` from the native client's environment, and a
connector-only override does not change the hooks' executable. The CLI checks the
Node version before loading storage: an unsupported runtime reports
`NODE_VERSION_UNSUPPORTED` with the required range, detected version and
executable, while Node versions before 18 may fail in the loader first. A missing
runtime module reports reinstall guidance; if the diagnostics module itself cannot
load, the bootstrap reports `CUEFLUENT_BOOTSTRAP_FAILED`. CLI and connector
diagnostics go to stderr; hook failures use the native `systemMessage` response
and do not fail the user's prompt. A closed diagnostic pipe never interrupts an
operation.

`ENTRY_STORE_ROOT_INVALID` is a malformed `CUEFLUENT_HOME`; the diagnostic names
the variable without its value. `STORE_SCHEMA_UNSUPPORTED` means the store's state
schema is not supported: preserve it in place, and only an explicitly agreed new
setup at a fresh [private location](setup.md#private-location) continues.
`STORE_ROOT_OCCUPIED` means the selected location holds foreign entries: preserve
them and confirm the intended location. `STORE_INCOMPLETE` means initialization
state is incomplete or changed, which includes a retained store whose layout or
settings are missing while its queues, runs and gates remain: preserve it,
investigate, and retry setup at the same location for an interrupted first
initialization. A location that is empty or holds only that first scaffold is
not a store yet: the connector and the read-only commands treat it as
unconfigured, and `cuefluent_setup` creates or resumes the store there. Never switch `CUEFLUENT_HOME` to bypass pending work; a second
store against the same notes cannot coordinate with the first. `STORE_SETUP_BUSY`
means concurrent activity in the setup directory; retry the same setup at the same
location. If the host cannot start the executable
or load the entry script, Cuefluent has not run and produces no diagnostic: check
the configured executable, installed path and working directory in the client's
connector settings or startup log. Diagnostics install no Node, change no client
configuration and select no other executable; a manually pinned package path must
be kept current when upgrading. How a desktop client renders stderr or hook
messages varies.

## Private store

The store holds settings, per-chat tracking and opt-out state, stable project
ownership, native source identity, verified transcript positions, queued
normalized conversation parts, complete draft bytes, the current run's recovery
records and the latest result (outcome metadata, paths, counts, warnings and a
direct request hash, never a note body or write authority). Bookkeeping,
sidechains, duplicate snapshots, compaction summaries and verified plugin command
exchanges are excluded from queues; oversized tool output is clipped with a notice
while prompts, replies and tool arguments stay intact. An append is processable
only after its record and transcript position are durable; unknown inherited
history or a changed source anchor stays pending.

| Situation | Queue outcome |
| --- | --- |
| Tracked, successful save | Selected parts removed; collection continues. |
| Untracked, input remains | Remaining input stays available. |
| Untracked, fully handled | Conversation and completed private drafts removed. |
| Draft skipped or save failed | Affected input remains; saved notes stay. |
| Nothing-useful result | Selected parts removed without a note write. |

Opt-outs and verified positions survive queue removal. Data arriving after a
selection is not consumed by that run. Cleanup never deletes notes or native
transcripts. Process-owned gates release when their worker dies; owner death is
never inferred from PID reuse or elapsed time, and gate files are never deleted or
relocated. On macOS filesystems that report a volume UUID, retained file
identities bind that UUID and inode: gates, transcripts, draft artifacts,
directory pins, setup journals,
queue identities and publication recovery retain the same identity when a reboot
renumbers the mount-time device. Live operations also pin the current device
until they finish. A different gate volume or inode is `GATE_REPLACED`; a volume
identity that cannot be read is `GATE_IDENTITY_UNVERIFIED` for gates or
`FILESYSTEM_IDENTITY_UNVERIFIED` for other files. Preserve the store and
investigate these errors; never recreate locks or save around failed coordination.
A public note destination need not be on a local disk. When macOS explicitly
reports that a filesystem has no volume UUID, public files keep native device
and inode checks. This supports that capability profile without treating an I/O,
permission or malformed response as a missing capability. Private gates still
require a UUID, and private stores remain limited to supported local filesystems.
A previously recorded UUID never silently changes to a device-number identity.
Live SMB, NFS and FUSE shares have not been verified by the synthetic capability
checks; the writer still refuses any filesystem operation or metadata it cannot
verify.
Linux, Windows and macOS filesystems without UUIDs retain native device and inode
identities. Reboot or remount recovery where those identities change is not
established; preserve affected
state and report the diagnostic instead of replacing its recorded identities.
Cleanup acknowledgments must match the current run (`RUN_INVALID`,
`QUEUE_CURSOR_MISMATCH` otherwise); finish pending work before changing packages.
A note save and its log entry are separate writes: a log failure never blocks
cleanup, retry details stay in the current run, and unconfirmed entries are
reported in the latest result.

## Native clients and collection

Direct note tools are ordinary MCP calls to a selected configured project; they
read no transcripts and claim no session provenance. Tracking and processing need
native binding: Claude uses direct plugin command expansion plus an exact
attachment nonce for copied-history boundaries; Codex uses native MCP turn
metadata, the selected skill item or its exact linked-text form (the installed
skill link, one space, one action, at most one trailing newline, as the whole
message), exact thread source metadata and current-turn checks. Quoted examples,
extra prose and other skill paths are rejected; an unretained installed path in
history stays pending. There is no newest-file, working-directory or
model-supplied identity fallback. Claude processing accepts stable 2.x releases
from 2.1.307 after rechecking effective settings, tools and context; other
clients return `PROCESSING_CLIENT_VERSION_UNSUPPORTED`, and a policy cap on the
requested effort returns `PROCESSING_EFFORT_UNAVAILABLE`.

Known native bookkeeping rows are excluded. Claude prompts with a prompt identity
are collected without origin fields, so text resembling local-command output may
be retained; rows without a prompt identity are reported gaps unless native
metadata marks them as bookkeeping. Image and tool-reference blocks produce
omission notices. A Stop hook may precede final persistence; durable retries and
idle reconciliation collect late rows. Automatic enrollment retains the first
post-setup prompt identity and waits for that exact boundary before collecting;
older history stays excluded. Claude prompt enrollment also requires the fresh
`UserPromptSubmit` hook context linked to that prompt by its native parent chain;
a copied prompt ID alone never authorizes collection. The proof accepts at most
256 linked native rows and keeps missing or unsupported proof pending. This also
protects chats whose fork happened before setup, without recording unconfigured
or manual-mode chats. `TRANSCRIPT_BOUNDARY_PENDING` means the boundary is
not yet synchronized: let the turn and background collection finish, then check
status. `TRANSCRIPT_BOUNDARY_AMBIGUOUS` means the native identity does not uniquely
locate it. Preserve the chat and queued work; use a new chat without forking for
future automatic tracking or ask to save selected content as a direct note.
Resetting tracking does not resolve an ambiguous boundary.

Claude rewrites copied fork rows to the fork's current prompt ID, so that ID cannot
separate inherited history from new input. A Claude fork already registered with
an unknown inherited boundary retains its fork policy and stays pending with
`HISTORY_INHERITED_BOUNDARY_UNKNOWN` until
a trusted inherited prefix is available. Status reports this limitation. Codex
uses verified history cutoffs to omit parent history. A prompt hook without its
native prompt identity is ignored. Automatic tracking requires enabled supported
native hooks, and a stopped host keeps state without running an OS service.

## Processing isolation

Queued processing runs in a private working directory with an ephemeral native
launch, hooks and unrelated plugins disabled, no general shell or network access,
and only the draft workspace MCP capability; the native client contacts its own
model provider with its own authentication. The launch disables prompt logging and
telemetry exporters and verifies the effective floor, including filesystem
canaries, before source input is delivered; if the floor cannot be verified,
processing fails without releasing input. Codex on Windows requires its explicit
MXC sandbox, a compatible host and access to the requested model, with no weaker
fallback. macOS private storage checks native ACLs as well as owner and mode bits
and returns `PRIVATE_ACCESS_UNVERIFIED` when `node:ffi` is unavailable.

## Note publication and filesystem metadata

These rules apply to direct notes, queued processing and activity-log writes.
Windows public-file metadata preservation needs verifiable security metadata;
missing privileges refuse the replacement rather than discard ACLs.

Existing-note saves capture the destination in a recorded recovery directory
before replacement and refuse a newly arrived file. An interrupted save can
briefly leave the original only in that directory; retry or `skip` restores or
completes it without overwriting a newer note, and conflicting recovery files are
preserved. Staging names end in `.tmp` and are never discovered as notes.

On macOS, the replacement inode has OS-managed `com.apple.provenance` metadata
that may differ from the original's. Cuefluent does not guarantee the original
value survives replacement and does not clear or set this attribute explicitly.
It is excluded from the preservation fingerprint and attribute limits. The writer
preserves ordinary extended attributes, including quarantine, and the original
ACL's explicit and inherited entries. When preparing an update, it reconciles
attributes assigned to its new temporary file with the inspected original. It
restricts the owned stage to owner-only mode before clearing its ACL during
preparation, including a retry interrupted with a deny-write ACL still present;
the original ACL and permissions are restored before publication. Changes detected
after staging still refuse publication. A macOS update records
its completed-stage checkpoint only after bytes, permissions and metadata are
restored, verified and flushed. Before that checkpoint, a retry can finish
interrupted preparation; afterward, it verifies and reuses the stage without
preparing it again. The original note's attributes and ACL are never cleared to
enable copying. Content, file identities, ownership, permissions and flags remain
checked.

The macOS attribute profile allows 128 ordinary attributes with a combined
256 KiB value payload. Unsupported names and values are refused. A changed note
whose owner or group cannot be reproduced by the current account is refused before
staging. A group inherited unchanged from the destination folder can be preserved
without membership; the completed stage must still match the original metadata. `NOTE_METADATA_UNSUPPORTED` means native metadata cannot be preserved or
verified: keep the note and pending draft, inspect filesystem capabilities,
ownership, group membership and permissions, and resolve the cause before
retrying. Do not strip attributes or ACLs to bypass the refusal.

## Output profile

The supported Cuefluent Markdown profile limits a file to 10 MiB, each source line
to 64 KiB, body structure to 20,000 nodes per section and 100,000 per document, and
metadata to a 64 KiB payload within a 2 MiB inspected source, with further bounds
on nesting and decoded content. The app's 256-document and 250,000-node corpus
allowances apply across its library, so per-file validation cannot guarantee admission into a full
library; annual logs count toward them and appear in app search. Review pages are
48 KiB of serialized JSON, sized for the output a host passes to its model from one
tool result (Claude Code's default is 25,000 tokens). Direct submissions are
128 KiB of content and 192 KiB of complete draft. Direct reads share the 48 KiB
serialized-result budget with review pages: a note that fits arrives whole;
otherwise it arrives in bounded UTF-8 ranges. A requested range can be up to
48 KiB of note bytes, reduced as needed for the result including its other fields
and JSON escaping. Queued processing has separate budgets: 8 KiB read ranges,
64 KiB of cumulative tool responses and 128 KiB of cumulative draft submissions. A queued
full-content replacement requires reading the whole original; exact edits can
preserve unread content without resubmitting it. A submission accepts up to 128
sources. Aim for 120 UTF-16 code units per locator. New or edited locators
allow up to 512. A [path-only repair](notes.md#repairing-metadata) can keep
an existing supported locator of up to 2,048 units unchanged. The writer can store
more across updates using [source pages](notes.md#source-metadata). The whole
header still has to fit 64 KiB, 4,096 nodes and depth 8, with at most 128
entries per collection. The number of citations that fit depends on their
fields and the rest of the header. A note check reads at most 1,024
notes in at most 512 folders to a depth of 16 and covers at most 32 MiB of them;
anything beyond that is reported as partial coverage. A file that cannot be read
counts as a note, one that turns out not to be UTF-8 counts toward the bytes, and
a note larger than the bytes that remain is not opened. The 32 MiB counts notes
that were read whole, so it is not a ceiling on the bytes read: a note that
changes while it is read is discarded and makes coverage partial, and what was
read of it is not counted. The ceiling on bytes read is 10 MiB, one note file,
for each of the 1,024 notes. A check's pages share the 48 KiB budget, and it
lists at most 20 items per finding with the remainder counted. Nothing is kept
between pages: each one reads the notes again, so a long report costs one full
read per page. A repair request selects at most 128 notes, each with at most 256
operations, and forms one batch of at most 64 changed notes within the 64 MiB a
run keeps privately; the notes after a full batch are deferred. A repair
preview's pages share the 48 KiB budget, and each page builds the batch again.
A note's change list holds at most 16 MiB; a larger one is refused
(`REPAIR_CHANGES_LIMIT`).
An alias selector fits within the supported 64 KiB source line; a replacement
alias is at most 256 UTF-16 code units. The note check excludes version-control
and recycle folders as listed in [notes](notes.md#checking-notes).

### Activity log links

Upgrade **all writers sharing the series to 0.31.0 or later** before
[redirecting log links](commands.md#redirect-or-restore-activity-log-links).
Older versions can reject the series and miss future activity entries.
Before downgrading, restore the links with a compatible writer and verify
the series. Desktop navigation depends on the installed reader.

One request selects one year, one active Markdown file and its byte-identical
copy at the same relative path in a separate archive. The archive boundaries
below apply. Use at most 2,048 UTF-16 code units each for the folder and
target and 4,096 combined including the slash. Each file and the resulting
log must fit the note profile. Identical valid notes with an unsupported
metadata version qualify for link changes because both copies stay intact.
Library review still reports their archive coverage as unavailable.
A complete preview fits 48 KiB and at most 4,096 changed lines.
An oversized change is refused as a whole. An annual log above the 10 MiB
read limit returns `LOG_NOTE_INVALID`. Preserve the log and report the
limit. The separate 2 MiB metadata inspection limit still applies.

Only canonical writer links with their original labels are eligible.
Unrecognized entries or a mix of active and already redirected entries for
the same note and archive block the change. Preserve the log and check
its layout and history manually. If the result would exceed the file or
source line limit, report the refusal and leave all entries intact.
The preview binds the settings, annual log, both note copies and proposed
bytes. The writer rechecks evidence before publication. Keep both copies
unchanged throughout the operation.

### Library review limits

The [library review](notes.md#review-my-notes) accepts up to 128 named
targets and 128 choices per scenario. Its file selection, authorized
dependencies and optional logs share a budget of 1,024 Markdown files,
32 MiB of input, 512 directories, depth 16 and 8,192 entries per directory.
It checks at most 1,024 attachment names and file identities without reading
their contents. A single-file destination never enumerates neighboring
files. The review skips version-control and recycle folders.

For [archive verification](commands.md#verify-archived-references), name
one sibling folder or a subfolder and 1–128 distinct Markdown files.
The combined folder and filename allow up to 16 directory levels.
Use exact portable spellings without absolute paths, traversal, version
control, recycle or `logs` components. The folder must be separate from
private storage and every configured note destination. File destinations
cannot use this option. Symbolic links and multiply linked files are
ineligible. The plugin never enumerates the archive.

Approved files share the remaining note and byte budget after the main
scan. At the note limit the plugin still checks the approved paths for
changes without opening file contents. A replacement, creation or deletion
invalidates the review even when coverage reports `note-limit`.
Missing files, access failures, unsafe paths, unsupported or invalid
notes, archived logs and limits reduce archive coverage. For a link to
match, climb directly to the parent of the notes folder, then descend
to the exact approved file. Encoded traversal, queries, images and prose
hints cannot establish an archive match. The tool checks heading anchors
and document paths without returning archive contents.

Each page rechecks the inventory. Keep the same inputs until `next` is null.
Results fit 48 KiB. Headings, aliases and IDs each show up to 20 whole
items, up to 512 bytes per item and 2 KiB per list. Relationship details
show up to 12 items with the same byte limits. Check the omitted counts.
The analyzer bounds per-note reference expansion at 4,096 occurrences or
2,097,152 UTF-16 code units and work ID hints at 1,024. The relationship
index covers at most 250,000 occurrences across the scan. A limit on
analysis makes the affected coverage incomplete. Neither reference checks
nor a modeled selection read or change desktop settings.

### Topic planning limits

[Maintain by topic](commands.md#maintain-by-topic) uses the directory
review limits above and the exact reviewed scope. Dependency-only and
protected notes may contribute anonymous counts for existing selected
terms. They cannot supply destinations or assignments. Logs never
supply lookup competitors.

- Supply up to 64 named topics, 128 selected paths to protect and
  256 routes. A destination accepts up to 128 distinct contributors.
  Section numbers are one-based H2 positions up to 10,000.
- Use single-line values. In UTF-16 code units, topic names allow
  128, queries 512, headings 1,024 and facts 2,048. Keep the entire
  request within 1 MiB. The planner reserves 1 KiB for pagination
  and framing. Allow for client metadata too.
- The section index accepts up to 250,000 sections and alias occurrences
  combined. Each JSON part allows 8 MiB. Reduce the scope on overflow
  and disclose the narrower coverage. Each serialized page fits 48 KiB.
- Each lookup samples up to eight visible current and eight proposed competitors.
  The separate comparison of restricted sections allows 250,000 term
  occurrences and 32 MiB of expanded UTF-8 text. If `competitorsPartial`
  is true, all restricted counts are unknown and require review.
  Evidence locations come from the review's sample of up to 12 details
  per note. Report omitted counts. When `graphPartial` is true, treat
  relationship counts as incomplete.

### Consolidation preview limits

The [consolidation preview](commands.md#preview-a-consolidation) uses the
library scan limits above and checks one directory destination at a time.
It compares the full bounded analyses, including occurrences omitted
from inventory display samples. File destinations support library review
and direct edits only.

- Keep the entire control request within 1 MiB. The preview reserves 1 KiB
  for framing and pagination. Allow extra room for any client metadata.
  Supply at most 128 KiB of
  authored Markdown, 128 submitted document sources and a complete draft
  of at most 192 KiB including metadata. Existing source pages participate
  in the comparison. Ordinary writer limits apply to edits and additions.
- Include up to 128 ordinary choices plus 128 separate `protect` choices,
  256 questions and 256 evidence mappings. In UTF-16 code
  units, queries allow 512, headings and facts 1,024, claims 2,048 and
  evidence locators 512. Section numbers start at one.
- Term and reference comparisons each allow 250,000 entries and 32 MiB
  of expanded UTF-8 text. Each detail list is limited to 8 MiB of JSON.
  If `terms.partial` or `references.partial` is true, report the
  unfinished check and treat counts as incomplete. A smaller comparison
  must disclose its narrower coverage.
- Each serialized page fits 48 KiB. Reuse the entire request with the
  returned cursor. A changed snapshot or proposal requires a fresh
  comparison. Never combine parts across proposals or treat a proposal
  as a save revision.

## What is verified

Deterministic checks cover protocol framing, the writer's atomic publication and
conflict rules, crash and interruption recovery, Windows ACL verification, hook
budgets and diagnostics on macOS, Linux and Windows. Rendered previews were
checked in Claude Desktop's Code tab and Codex Desktop. Checks do not establish
desktop rendering of diagnostics, live hook activation, native processing
isolation on an unaudited platform, reboot recovery, Cuefluent corpus admission or
search ranking, and per-file validation does not prove admission into a full
corpus. A note check's alias counts follow the consumer's warning rule and were
compared on synthetic notes with the app's own parser and corpus assembly; the
check does not run the app, and a note the app refuses to load raises no warning
there while the check still counts its aliases. The chat-decision flow (an accepted save, a declined decision that leaves
the draft pending, and a discard, with saved bytes compared to the retained draft,
and a full 48 KiB page delivered inline including CJK text) is not yet verified
live on Claude Code in Terminal, Claude Desktop's Code tab or Codex Desktop; nor
are ordinary Claude chat and Cowork. The Codex processing transport has native
macOS coverage; its Windows and Linux acceptance, Linux processing and
metadata-preservation branches, and Windows desktop command rendering are pending.
Do not describe deterministic coverage as native platform support.
