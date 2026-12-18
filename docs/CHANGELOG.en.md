# Changelog

[简体中文](../CHANGELOG.md) | **English**

## V1.3.1 — 2026-12-18

- Retry malformed single-message drafts once in an isolated, tool-free session. Check the new draft before delivery.
- Reconcile direct messages with request coverage and WeChat receipts. Report background memory processing usage separately.
- Track source dates, attribution and revisions across retrieval, review and delivery. Read older journals without creating revision tables.
- [Full release notes in Chinese](UPDATES.md#v131--2026-12-18)

## V1.3.0 — 2026-12-17

- Route text drafts separately from images, tool requests and merged messages. Validate structured replies and report token usage.
- Share a V2 profile across tasks, record contact details and track memory revisions with their sources and dates.
- Track questions in groups, quote original messages, assign contact numbers, retrieve video files and schedule optional attachment cleanup.

See [V1.3.0 changes and upgrade steps in Chinese](UPDATES.md#v130--2026-12-17).

## V1.2.3 — 2026-12-13

- Fix native mentions for punctuation-only names and detect Moments windows in Chinese and English. Add opt-in desktop alerts.
- Reduce SQLite queue contention and idle writes. Batch memory updates and optionally run vector queries in a worker thread.
- Document the unsuccessful automated repair attempt, the manual fix and the regression results against V1.2.2.

See [V1.2.3 notes, validation and upgrade steps in Chinese](UPDATES.md#v123--2026-12-13).

## V1.2.2 — 2026-12-07

- Fix group-title parentheses matching, native mention selection, same-title WeChat windows and review timeout classification.
- Align generation and review on conversational premises while preserving the persona core and ordinary corrections.
- Add optional per-group processor access and Moments comment support.
- Keep future notes in [the unified update document](UPDATES.md). The host records automatic repairs after validated deployment, with task deduplication; manual changes follow the same journal.

See [V1.2.2 notes, validation and upgrade steps](UPDATES.md#v122--2026-12-07).

## V1.2.1 — 2026-11-30

- Added a resumable Linux installation wizard and verified model switching.
- Adjusted group participation and advice, limited repeated WeChat expressions, and added occasional observations to the V2 heartbeat.
- Added optional Codex image generation and character thread sections. Reference selection considers current appearance and requested camera perspective.
- Fixed queue lock contention during proactive delivery and improved video receipt verification.

See the [V1.2.1 release report in Chinese](RELEASE-1.2.1.md).

## V1.2.0 — 2026-11-18

- Memory now tracks fact validity and strength independently, aligns rescheduled events across days and invalidates summaries when their sources change. Index maintenance runs in the background.
- Heartbeats can resume a storyline when its place and time fit. A thread waits for new evidence or a due step before advancing again.
- Unmatched image receipts can be reconciled without blocking later deliveries when the sender verifies the target and cleared editor. Ordinary text needs one fewer desktop-control round trip.
- An optional daily timer removes this project’s reader/OCR workers after at least 24 hours stopped. The public desktop network templates take the subnet from the deployment environment.
- The gallery now shows three private-chat exchanges. See the [validation results](VALIDATION-1.2.0.en.md) and the [Windows GUI backlog](ROADMAP.en.md).

## V1.1.0 — 2026-11-17

This release publishes the current Ruanruan source snapshot. The repository remains ruanruan. Software and persona editions are independent: V2 stays active and V1 remains available.

### Conversation and latency

- API-based M0 participation decisions for ambient group chat, with local bypass for eligible genuine private messages and native mentions/quotes.
- Fixed 15-second ambient group batching; direct interactions retain a two-second per-speaker quiet window. Database intake does not OCR every message.
- Direct Responses requests for API-backed M2 and re-review. Quiet decisions and limited simple social exchanges use local validation; other text receives fact review. M1/M3 keep their runner.
- Generation owns emotion, relationships and voice. Review checks explicit factual contradictions, bookkeeping and actions; missing records alone do not reject a reply.
- Overlapped UI preflight, final destination/text/mention/receipt verification, and a shared foreground deadline.

### Life, recovery and interfaces

- Fifteen-minute awake checks and two-hour sleeping checks, paused group processing during sleep, and a multiple-message private wake threshold.
- Weekly roster, weather, financial settlement and delivered plans feed life state; dreams remain separate.
- Minimized-window recovery, local OCR/RPC recovery and optional default-account login attempts. QR scans, phone confirmations and security verification remain human tasks.
- Persistent delivery state, cursors, takeover and receipts; uncertain sends are not blindly replayed. Repair attempts are deduplicated by fault and diagnostic state.
- Separate POST /v1/chat interface with required text and optional viewer/room identity, idle speech and playback feedback. Generated text is not treated as confirmed playback.
- Opt-in proactive-contact prototype with familiar-contact selection, sleep/busy avoidance and limits of three decisions and two deliveries per day.

### Distribution and deployment

- Updated Chinese/English overview, diagrams, model examples, deployment and database architecture.
- Only schema and initialization code is shipped. No database files, WAL/SHM, conversations, account bindings, relationship ledgers, vectors, tokens or runtime backups.
- Host/path placeholders in deployment templates; WCB_MEDIA_ROOT selects private media. Text-only setup works without copying a private asset library.
- The local administrator integration and other deployed projects are outside the publication.

### Known limits

- Proactive delivery authorization still has a known database-lock conflict; keep the prototype disabled for a stable deployment.
- The proposed memory-decay, cross-day event alignment, cross-event summaries and retrieval read/write separation are not implemented in this snapshot.
- Model IDs and reasoning settings depend on the selected endpoint.
- Offline checks use isolated directories and synthetic inputs; real WeChat, live playback and conversational behavior require deployment acceptance.

## V1.0.0 — 2026-11-06

Initial public source release: official Linux WeChat intake and GUI sending, persona generation/review, evidence-linked memory, media, life state, manual takeover and deployment documentation.


## V1.1.0 validation

Compilation and empty-database initialization passed. TypeScript: 621/629 passed, with eight failures retained; script checks: 14/14; selected Python checks: 80/80. This is a source snapshot with known failures, not an all-green release. See [validation details](VALIDATION-1.1.0.md).
