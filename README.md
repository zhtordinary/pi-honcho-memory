# pi-honcho-memory

Honcho long-term memory extension for Pi. This package keeps project-scoped
recall, explicit user-confirmed conclusions, local outbox recovery, and
subagent/Side isolation in the Pi runtime. It contains no credentials; endpoint,
workspace, peer, and local authentication settings remain device-local.

## Runtime flow

1. Resolve the base session from persistent directory mappings or the configured session strategy.
2. On every turn, classify explicit project references with `~/.honcho/projects.json`; otherwise keep the current project session. Project routing remains independent of the one-time preference snapshot, including in tools-only recall mode.
3. On the first agent turn with a substantive prompt, query only two hard-bounded sources: the explicit `curated_global` preference session and the active project session. Global entries must be explicit; active-session entries must be `level=inductive` with `pattern_type=preference`. Project classification selects the active session; its query prefix is a semantic hint, not an isolation boundary. Other project sessions, session facts, activity summaries, behavior patterns, and project-local curated facts are not injected automatically. Greetings and continuation-only prompts do not trigger recall.
4. Store one visible `Relevant long-term preferences` message when relevant entries exist; diagnostics retain the prompt, project, filters, candidate source sessions, distances, and final entries for `/honcho:status`.
5. Reopen and branch from the saved snapshot without another automatic recall. Exclude the snapshot from model context when its project, directory, workspace, or peer scope no longer matches; if compaction removes it, leave it in history without re-injection.
6. Persist sanitized current-turn evidence to device-local `~/.honcho/outbox/` before upload. Every batch keeps its original project session, endpoint/workspace/peer scope and stable batch/chunk metadata. The Honcho deriver and Dream pipeline extract project facts and cross-session observations in the background; curated entries remain available for explicit user-confirmed searches and corrections.

## Upload failure and recovery

- Each upload call contains at most 100 messages, preserving batch/chunk IDs across partial success. Text chunking counts the continuation marker inside the server message limit; an attempted legacy batch with no accepted chunks is safely re-chunked before automatic recovery, while partially accepted oversized batches remain fail-closed.
- The outbox is not synchronized or placed in the shared source tree. Directory permissions are 0700 and records are 0600; records contain sanitized user/assistant text, not API credentials. Successfully acknowledged batches are removed; unconfirmed batches remain after a process restart.
- Active uploads use bounded automatic retries for connection, timeout, rate-limit and server errors, with backoff and batch reconciliation before each retry. Startup, semantic-session switches and completed turns automatically drain retained outbox records; the server-side `pi_upload_batch`/`pi_upload_index` contract makes replay idempotent.
- Upload status changes from syncing to connected after active work completes. A live Honcho connection with retained unconfirmed batches is shown as `connected · unconfirmed`, while initialization or live connectivity failures remain offline. `/honcho:status` reports pending and unconfirmed batch counts, plus the emitted/restored preference item count for this session and the configured result/token limits. Counts follow source-item boundaries after token truncation; restored history without count metadata reports unknown, not a guess from numbered prose.
- `/honcho:retry` remains an explicit diagnostic fallback for a permanent service or metadata conflict. Normal network recovery does not require a user command; accepted records are acknowledged and missing records are replayed automatically through the idempotent server path.
- Honcho message creation does not provide atomic idempotency. If a timed-out server write is still running, confirmed missing-message replay can duplicate messages; keep uncertain batches until the server is settled. The default unconfirmed retry does not replay those missing messages.
- An exclusive per-batch directory lock plus content-fingerprint CAS prevents concurrent local writers and stale recovery workers from replaying or deleting a newer result. New locks record the owning PID and token; a dead owner is reclaimed safely, while live or malformed locks remain blocked. Empty legacy locks are reclaimed only after 24 hours of inactivity. Corrupt or mismatched records fail closed.
- Changing endpoint/workspace/peers does not send old evidence to the new service. Old outbox records remain on the originating device.
- Existing Pi/Reader processes require a separately authorized reload/restart to load a new package version. New sessions use the synchronized source.

Pi loads device-local connection settings from `~/.honcho/config.json` and merges shared policy from `~/Sync/pi-state/honcho/config.json`, exposed locally as `~/.honcho/config.shared.json`. Shared policy wins for recall behavior; each device keeps its own API endpoint, credentials, and absolute-path session mappings. `pi-agent-init.sh` creates the shared-config symlink after synchronization.

Automatic preference recall runs at most once, on a session family's first substantive prompt. It uses two bounded session filters, four results, a `0.35` semantic distance boundary, and an approximately 800-token provider-neutral budget. A result is stored as a project-scoped context message; an empty, offline, or tools-only first attempt remains empty without a card or automatic retry. Reopening, forking, side questions, and promotion reuse the existing snapshot without refreshing it. A different project, working directory, workspace, or peer identity cannot receive the original snapshot; older cards without verified scope remain in history but are excluded from model context. If Pi compaction removes the card from model context, it stays in history and is not re-injected. Deleting a Honcho memory does not change snapshots already stored in existing sessions; new sessions observe the deletion. Legacy `injectionFrequency` and refresh-TTL settings do not change this behavior. `/honcho:interview` writes explicit global preferences to `curated_global`. `honcho_conclude` requires an explicit `scope` (`"project"` or `"global"`), forbids transient task/bugfix logs or rules already documented in project docs, and requires interactive user confirmation (`ctx.ui.confirm`) before creating a curated session or writing; `honcho_search` stays scoped to project facts or decisions. Unified project sessions can read historical hashed sessions via read-only `sessionAliases` without modifying existing database records. An unknown ordinary directory is not enrolled automatically: the first substantive prompt in a real interactive main session offers repository/directory candidates, a confirmed formal session name, custom naming, or `本次跳过`. Skip is session-scoped and can be reopened with `/honcho:enroll`; until confirmation there is no bootstrap, recall, upload, or hash-named Honcho session. Confirmed mappings are device-local and keyed by canonical repository/path identity; symlink aliases and their physical targets share one mapping, while old history is never merged automatically. Subagent sessions (`PI_SUBAGENT_*` or `pi-web:subagent`), Side chat sessions (`pi-web:side`), forks, non-UI sessions, and ephemeral/test directories (`/tmp`, `/var/folders`, `~/.local/share/pi-web-reader/logs`, `NODE_ENV=test`, `VITEST`, `PI_HONCHO_DISABLE=1`, `--no-session`) never open enrollment and skip bootstrap, automatic recall, message uploads, file migrations, and Honcho tools/setup commands; Side chats keep any inherited parent snapshot card visible for prompt cache stability without querying or writing Honcho.

A trusted project can opt into a separate workspace using `.pi/honcho-workspace.json` alongside a regular `.pi/settings.json`:

```json
{ "workspace": "project-workspace", "peerName": "project-user", "aiPeer": "project-assistant" }
```

The file accepts only these three identifiers; it cannot override the endpoint or credentials. Linked workspaces and automatic memory-file migration are disabled, and the upload outbox uses a project-scoped private directory under `~/.honcho/outbox/`. Untrusted, malformed, or symlinked overrides fail closed rather than falling back to the shared identity.

```bash
cd ~/.pi/agent/packages/pi-memory-honcho
npm test
npm run typecheck
```

Typecheck uses a disposable non-synchronized copy and existing managed dependencies; it never creates `node_modules` in the shared source tree.

Use `/honcho:enroll` to reopen a skipped project enrollment, and `/honcho:doctor` for a live connectivity and session check. The package does not require or load `npm:@zhtordinary/pi-honcho-memory`. Explicit memory tools (`honcho_profile`, `honcho_search`, `honcho_context`, `honcho_conclude`, `honcho_seed_identity`) are registered with `defaultActive: false` and activated on demand via the lightweight `model-only` `honcho_enable` tool.
