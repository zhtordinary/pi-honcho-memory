## 1.0.30 - 2026-12-30

- Canonicalize symlink aliases and physical project paths for Honcho mappings and per-directory session keys.
- Clarify enrollment choices as reuse of a registered project or creation of a local binding, and report cancelled enrollment instead of silently continuing.

## 1.0.29 - 2026-12-18

- Add a lightweight `model-only` `honcho_enable` activator and register the 5 Honcho memory tools (`honcho_profile`, `honcho_search`, `honcho_context`, `honcho_conclude`, `honcho_seed_identity`) with `defaultActive: false` so non-memory turns avoid carrying unused schemas while keeping automatic preference recall and turn upload unchanged.

## 1.0.28 - 2026-12-12

- Make the release typecheck use its declared local TypeScript dependency when the managed Pi dependency tree is unavailable in CI.

## 1.0.27 - 2026-12-12

- Correct the public GitHub repository metadata to `zhtordinary/pi-honcho-memory` and publish through the configured GitHub Actions OIDC trusted publisher.

## 1.0.26 - 2026-12-12

- Prepare the independently maintained Honcho memory extension for public npm distribution with repository metadata, a public-safe package file list, and GitHub Actions Trusted Publishing.
- Keep credentials, device-local configuration, outboxes, AOCI working state, and test fixtures out of the published package.

## 1.0.25 - 2026-11-28

- Require explicit `scope` (`"project"` or `"global"`) on `honcho_conclude` and tighten tool guidance to forbid transient bugfix logs, changelogs, cross-project writes, or rules already recorded in project docs.
- Gate `honcho_conclude` writes behind interactive `ctx.ui.confirm` approval, failing closed when confirmation UI is unavailable or declined without creating curated sessions.

## 1.0.24 - 2026-11-26

- Add explicit project enrollment for unknown ordinary directories: only a real interactive main session may choose a suggested formal project name or use `/honcho:enroll`; `本次跳过` is session-scoped and reversible, and unconfirmed projects never bootstrap, recall, upload, or create a hash-named Honcho session.
- Reuse confirmed project-identity mappings and repository candidates across the current device; preserve existing history and never merge or rename old sessions automatically. Side chats, subagents, tests, temporary paths, forks, and non-UI sessions never open the enrollment dialog.

## 1.0.23 - 2026-11-25

- Automatically disable Honcho (`enabled: false`, `saveMessages: false`) in ephemeral/test environments (`/tmp`, `/private/tmp`, `/var/folders`, `os.tmpdir()`, `~/.local/share/pi-web-reader/{logs,build}`, `.pi-reader-cache-probe*` / `.pi/reader-cache-probe*`, `PI_SUBAGENTS_TEMP_ROOT`, `NODE_ENV=test`, `VITEST`, `JEST_WORKER_ID`, `PI_HONCHO_DISABLE=1|true`, and `--no-session`).
- Fully isolate subagent sessions (`PI_SUBAGENT_CHILD`, `PI_SUBAGENT_RUNNER_PID`, `PI_SUBAGENT_EXTENSION_BINDINGS`, `PI_SUBAGENT_PARENT_SESSION`, or `pi-web:subagent`) and Side chat sessions (`pi-web:side`): skip `bootstrap()`, automatic recall, `agent_end` uploads, file migration, and memory tools (`honcho_profile`, `honcho_search`, `honcho_context`, `honcho_conclude`, `honcho_seed_identity`) plus write commands (`/honcho:setup`, `/honcho:interview`, `/honcho:map`), while keeping inherited parent `honcho-memory-context` cards visible in Side chats for prompt cache prefix preservation.

## 1.0.22 - 2026-11-25

- Lazily initialize Honcho server sessions only on real turn uploads or explicit session-mutating operations (`agent_end` with uploadable turn content, file migrations with entries, `honcho_profile`, `honcho_context`, `honcho_seed_identity`) instead of creating empty sessions during `session_start` bootstrap or semantic project switches.
- Keep `queryLongTermConclusions`, `queryProjectConclusions`, `honcho_search`, `honcho_conclude`, and `/honcho:doctor` free of empty base-session creation, and prevent subagent sessions from materializing server sessions.

## 1.0.21 - 2026-11-25

- Redact JSON credential keys (`access_token`, `refresh_token`, `id_token`, `session_token`) and standalone JWT tokens before saving to outbox or submitting via explicit memory tools/commands.
- Skip automatic turn message uploads and file migrations inside subagent sessions (`PI_SUBAGENT_CHILD`, `PI_SUBAGENT_RUNNER_PID`, `PI_SUBAGENT_EXTENSION_BINDINGS`, or `pi-web:subagent` session marker).
- Add optional `scope: "project" | "global"` to `honcho_conclude`, allowing stable cross-project user preferences to be written directly to `curated_global`.
- Add read-only `sessionAliases` (plus local mapped directory hash fallback) so unified project sessions retain automatic preference recall and `honcho_search` access to historical hashed sessions without rewriting the database.

## 1.0.20 - 2026-11-24

- Persist one scoped preference snapshot attempt per session family; reuse it across resumes, forks, side questions, and promotions without another automatic recall.
- Keep an empty or unavailable first attempt empty, and exclude unscoped historical cards or snapshots from a different project from model context.
- Keep semantic project routing and upload-status isolation while removing per-turn injection and automatic refresh settings.
- Allow trusted projects to select a separate workspace and peers without changing the shared endpoint or credentials; keep project outboxes and runtime memory state isolated.

## 1.0.19 - 2026-11-24

- Bound automatic recall to the explicit `curated_global` preference session and the active project session; unrelated project sessions are no longer eligible.
- Reset cached memory and first-turn recall state whenever semantic project routing changes sessions, preventing the previous project's context from crossing the boundary.
- Add recall diagnostics for the prompt, project, filters, candidate source sessions, distances, and injected entries; expose the latest summary through `/honcho:status`.
- Save `/honcho:interview` preferences to `curated_global`; keep project facts and decisions on explicit `honcho_search`/`honcho_conclude` paths.
- Add regression coverage for session filters, source diagnostics, and project-session cache resets.

## 1.0.18 - 2026-11-24

- Keep the original memory message object when its rendered content is unchanged, preserving provider cache prefixes across session branches.
- Continue replacing changed memory and removing stale or ineligible memory; add regression coverage for all three cases.

## 1.0.17 - 2026-11-23

- Narrow automatic cross-session preference recall to a `0.35` semantic distance boundary and include the classified project in the query.
- Skip automatic memory recall for greetings and continuation-only prompts instead of injecting generic preferences.
- Refresh restored memory against the current prompt and omit stale context when no relevant preference is found.
- Add regression coverage for low-information prompts, project-scoped queries, and resumed-session refreshes.

## 1.0.16 - 2026-10-21

- Reclaim stale Honcho outbox locks only when a recorded owner process is dead or a legacy empty lock has been quiet for at least 24 hours; prevent one killed Pi process from keeping every session at `connected · unconfirmed`.
- Add regression coverage for dead-owner and stale-legacy lock recovery.
- Keep continuation markers within the Honcho message-size limit and re-chunk legacy oversized batches when the server has accepted none of their chunks.
- Narrow custom `before_agent_start` events before reading user prompts so the package type-checks against the current Pi event union.

## 1.0.15 - 2026-10-17

- Tolerate an extension ctx invalidated by session replacement or reload in status updates: `ctx.mode` is now read inside the guarded block together with `ctx.ui`, so a stale ctx in the initialization failure path no longer becomes an unhandled rejection that terminates the whole pi-web process.
- Add regression coverage for status updates and for initialization settling with a ctx invalidated mid-flight.

## 1.0.14 - 2026-10-13

- Automatically drain retained outbox batches on startup, session switches and completed turns; normal recovery no longer requires `/honcho:retry`.
- Require the Honcho server idempotent batch contract for safe replay of `pi_upload_batch`/`pi_upload_index` records.
- Add regression coverage for automatic retained-batch recovery without user confirmation.

## 1.0.13 - 2026-10-13

- Distinguish a live Honcho connection with retained unconfirmed batches from an actual offline connection; show `connected · unconfirmed` instead of sticky `offline`.
- Add regression coverage for status precedence when active uploads and historical failures coexist.

## 1.0.12 - 2026-10-13

- Enable bounded automatic retries for active upload connection, timeout, rate-limit and server failures, with batch reconciliation before retry.
- Keep retained outbox batches manual after process restart and preserve explicit confirmation before replaying missing messages.
- Add regression coverage for retry success and bounded retry exhaustion.

## 1.0.11 - 2026-10-13

- Refresh upload status after semantic project routing switches the active Honcho session, so a retained outbox from the previous session cannot leave the active session falsely offline.
- Add a regression test for status refresh across project-session switches.

## 1.0.10 - 2026-10-11

- Count rendered preferences from source-item boundaries, not numbered text inside a conclusion; account for token truncation.
- Reuse recorded injection counts on session restore. Older history with no count metadata reports unknown without changing recall eligibility or adding another memory message.
- Add nested-numbering and historical-count regression cases.

## 1.0.9 - 2026-10-11

- Keep upload calls within Honcho’s 100-message request limit while preserving stable chunk IDs across partial success and manual replay.
- Run the normal typecheck command in a disposable local copy; never create `node_modules` in synchronized source, even temporarily.
- Add a 260-chunk regression fixture; all 19 offline tests and the normal typecheck command pass.

## 1.0.8 - 2026-10-11

- Report the current session’s emitted/restored preference-list item count in `/honcho:status`, alongside the configured result limit, token budget and upload state.
- Keep candidate totals in the server dashboard separate from per-session injection; do not infer injection from the full inductive document count.

## 1.0.7 - 2026-10-11

- Fix second-turn project routing: project classification runs before the first-turn preference injection gate, including tools-only mode.
- Persist sanitized current-turn uploads in device-local `~/.honcho/outbox/`, bound to endpoint/workspace/peers and the original project session.
- Remove blind SDK/scheduler POST retries; retain unconfirmed uploads and reconcile batch/chunk metadata before explicitly confirmed missing-message replay.
- Add `/honcho:retry` and truthful pending/failed status; startup and shutdown do not silently replay failed tasks.
- Add red/green regression coverage for routing, process restart, lost responses, scope isolation, exclusive batch locks and local file permissions.
- Server-side message creation has no atomic idempotency key: an accepted request still running during confirmed replay can duplicate messages. Uncertain replay requires user confirmation.


- Reconcile shared recall policy from `~/Sync/pi-state/honcho/config.json` with device-local endpoint, credentials, and session mappings through `~/.honcho/config.shared.json`.
- Default automatic recall to the first turn instead of dynamic per-turn system-prompt injection.
- Reduce default automatic recall to four conclusions and an approximately 800-token provider-neutral context budget.
- Reuse the newest current-policy memory message on session resume instead of appending a duplicate.

## 1.0.6 - 2026-07-29

- Introduce a versioned `preference-only` memory-context policy shared by query filtering and Pi context migration.
- Reject legacy runtime memory messages that do not carry the current policy/version instead of treating every `honcho-memory-context` message as valid.
- Keep historical Honcho evidence untouched; this release changes recall eligibility, not stored data.

## 1.0.5 - 2026-07-29

- Restrict automatic injection to cross-session `inductive` observations explicitly typed as `pattern_type=preference`.
- Exclude deductive activity summaries and inductive behavior, tendency, personality, and correlation patterns from prompt injection while keeping them stored in Honcho.
- Label injected context as `Relevant long-term preferences` to reflect its actual semantic boundary.

## 1.0.4 - 2026-07-29

- Restrict automatic prompt injection to cross-session `deductive`, `inductive`, and `contradiction` observations produced by Honcho's long-term Dream pipeline.
- Remove current-session and project-local filters from automatic recall; keep project-scoped conclusions available only through explicit `honcho_search` calls.
- Widen the long-term semantic distance threshold to `0.50`, matching the derived observation distance distribution while preserving semantic filtering.

## 1.0.3 - 2026-07-29

- Restore automatic recall of current-project conclusions produced by Honcho's background deriver.
- Merge derived conclusions with explicitly curated memory and cap the combined results at the configured search limit.

## 1.0.2 - 2026-07-27

- Remove automatic raw-message search, project summaries, full profiles, peer cards, and tool hints from prompt injection.
- Retrieve only semantically relevant Honcho conclusions through the strict conclusions query endpoint, filtered by observer, observed peer, and current project session with cosine distance `0.30`.
- Inject nothing when the current project has no relevant derived conclusions.
- Keep the selected semantic project for follow-up prompts unless another project is explicitly identified.
- Change `honcho_search` from raw message search to current-project conclusion retrieval.
- Remove the 1.0.1 greeting/model heuristics; relevance and absence are now determined by the long-term conclusion store.

## 1.0.1 - 2026-07-27

- Upload only the current user/assistant turn instead of re-uploading the full Pi conversation after every turn.
- Reject retrieved content containing prior persistent-memory blocks, internal session state, or memory tool instructions.
- Remove duplicate and low-signal greeting results before rendering relevant memory.
- Skip automatic memory search and injection for greetings and model-identity questions.
- Stop automatically injecting the AI peer card and AI peer profile; they remain stored and available through Honcho tools.
- Add regression coverage for upload boundaries, recursive recall, deduplication, and low-information prompts.

## 1.0.0 - 2026-07-27

- Forked the verified local behavior from `pi-memory-honcho@0.3.3` into an independently maintained private Pi package.
