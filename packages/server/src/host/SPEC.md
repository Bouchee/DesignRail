---
id: submodule-server-host
type: submodule-design
status: active
title: host — application wire and composition
parent: module-server
depends-on: [module-contracts]
tags: [host, public-surface-checked]
---

## Responsibility

The browser/host wire and composition root: Bun HTTP/WebSocket serving, static SPA, typed method
handlers, event fan-out and the host startup and shutdown lifecycle.

On project.setTrust revocation, interrupt active selection operations in that project and await SDK cleanup.
Then reconcile the workspace MCP connections. Leave idle chats and unrelated projects running.

## Public surface

`createServer`, `CreateServerOptions`, `RunningServer`, `bootHost`, `BootHostOptions`, `BootedHost`.

## Ownership and lifecycle

`createServer` creates/claims the data directory through `proper-lockfile` before application-state
reads/writes. A second writable host fails immediately. The lock library provides atomic acquisition,
heartbeat, stale detection and compromised-lock failure. Startup errors release the claim; failed
socket binding also clears the startup review timer and injected service callbacks. Shutdown refuses
new HTTP/WebSocket work and stops configuration watchers before cancelling resources. It waits for
accepted WebSocket requests, including abandoned replay entries, then finishes session, workspace-creation,
MCP connection/OAuth and turn cleanup. Cleanup failures are reported after all pending cleanup
settles and retain writer ownership. `shutdown()` returns the same promise on repeat calls.
Low-level `stop()` closes resources immediately while starting that same drain.

`bootHost` initializes local logging/crash recording and applies the stored environment. Login-shell
import requires explicit `resolveShellEnv:true`; an ordinary embedder/test keeps its given environment.
Exact port mode rejects a taken port; free mode searches upward. SIGINT/SIGTERM await shutdown. Fatal
uncaught faults append a local record to `<dataDir>/logs/crash.log` and echo it to stderr. The formatter
masks nested credential fields, common credential assignments, authorization and cookie headers, URL
userinfo and private keys. Each record fits 64 KiB of UTF-8, including its header and truncation marker.
POSIX directories and files use owner-only permissions (0700 and 0600), including on reuse. A linked
log directory, linked file or non-regular file prevents the append. Later faults join pending stderr writes.
The host waits up to one second for stderr before exiting with code 1. No telemetry is sent.

## Web access key methods

`webAccess.status` and `webAccess.configure` call the agent key owner and return only configured status.
The key is stored outside AppConfig and never included in settings broadcasts.

## HTTP contracts

- `/images/<sessionId>/<sha>` GET/HEAD serves projected chat images through `images`, with no-store,
  nosniff, sandbox CSP and a raster MIME allowlist. The agent source must confirm the owning chat is
  attached and live on every cache hit or miss; no route-driven session or disk attachment is allowed.
  Session deletion forgets cached images and host stop resets the source/cache. Other methods get 405.
  Child transcripts use parent-owned references after the existing parent/child ownership check.
- `/health` returns `ok`. Static assets are rooted at `staticDir`; unresolved SPA routes receive
  `index.html`. The transport host is an input, defaulting to same-origin/localhost.
- `/files/<workspaceId>/<relpath>` resolves through filesystem containment, streams current worktree
  bytes with `Cache-Control:no-store`, and answers 404 for bad ID, path escape or missing/non-file
  entries. Optional `maxBytes` rejects malformed caps with 400 and over-limit files with 413 before
  opening the body. Announced Content-Length bounds bytes even if the file grows.
- `/blob/<workspaceId>/<oid>/<relpath>` accepts a 40/64-hex immutable Git object identity and a blob
  path. Bad identities, trees/gitlinks, escapes and projectless chats are 404. A bounded `cat-file -s`
  refuses blobs over 64 MiB before content reads. The body streams Git stdout, carries immutable
  one-year cache headers, respects request/body cancellation and kills its process after five minutes.
  It does not buffer the entire blob.
- Both routes classify a bounded 8 KiB head, use the shared extension/type fallback and send nosniff.
  HTML/XHTML/SVG receive `Content-Security-Policy:sandbox; default-src 'none'`.
- `/view/<workspaceId>/<relpath>` serves a deliberate external-browser preview with the same
  filesystem containment as `/files/`. GET and HEAD use no-store, nosniff and standard MIME types
  for associated assets. Active HTML/XHTML/SVG has an opaque sandbox origin. Its CSP permits local
  page assets within that workspace and blocks fetch, WebSocket, workers and forms. Keep CORS disabled.
- `/fonts/<file>` GET serves validated user-font types with no-cache; PUT requires the non-simple
  `X-ThinkRail-Request:font-upload` header. Header absence is 403; size, count, invalid font and I/O
  errors retain their 413/409/422/500 results. Other methods, including preflight, receive 405 with
  `Allow:GET, PUT`. No CORS headers are added. Upload size is checked before and during streaming.
- `/speech` is a binary audio WebSocket tagged at upgrade and handled by the speech relay. It does
  not join JSON request replay, channel subscriptions or terminal ownership.
- `/attachments/<encoded-name>` accepts bounded raw browser `PUT` bytes up to 100 MiB per file and
  requires `X-ThinkRail-Request:attachment-upload`. The host serves no CORS preflight. A `workspace`
  query binds the upload to that live workspace and returns its relative input path and a cleanup
  receipt. Without a workspace the host returns a staging ID for `workspace.startCreate` kickoff.
  `DELETE /attachments/<receipt>` takes the same header and, for an already written file, its exact
  workspace. It only removes an unchanged file from that upload or an unclaimed staging ID.

### Workspace kickoff attachments

The background creation record owns the staged IDs once creation begins. The Host validates IDs
before starting the job, imports the inputs into its registered workspace before the first prompt,
and puts only workspace-relative paths in the prompt's `Attached files:` trailer. Dismissing a failed
or interrupted job releases its staging unless the caller chose Edit & retry. Unclaimed staging is
bounded and swept on later staging requests. Browser uploads and staging never grant access to an
arbitrary Host path. Inputs are visible in Files under `.designrail/context/attachments`.

## WebSocket request/replay contract

`?client=` identifies a frontend surface and addresses terminal/search output. `server.welcome`
contains the protocol version, host platform, projects, config and available host/speech metadata.
The host resolves workspace/session ownership; a client key is not authentication.

`client.reportError` validates bounded report fields and writes only the closed error kind and a
recognized JavaScript error class to the local logger. Unknown classes become `Error`; supplied stacks,
boundaries and arbitrary payload text never enter logs or leave the host.

Each `(clientKey,requestId)` owns one handler promise and serialized response. Matching reconnect
replays join/return that work; conflicting fingerprints reject. A page acknowledges read replies with
`{ack:[id]}` and sends `{resume:[id]}` on reconnect. Unacknowledged successful results are not evicted.
A still-running request omitted/acked by the client becomes abandoned but remains tracked until its
handler settles; it cannot execute again. The 60-second disconnected-client reap waits until no work
is pending, then clears transport ownership. Disconnecting never cancels an agent session.
Each ACK/resume batch that abandons requests logs per-method counts at debug. The host warns once per
minute when the aggregate is nonempty and flushes remaining counts on stop. The counts exclude request
IDs and payloads.

The replay cache defaults to 512 live entries, 2048 tracked entries and a 16 MiB retained-answer byte
budget. Overflow refuses new work. An oversized result may be sent once but is remembered as executed
without retaining its answer; its replay reports that the answer is unavailable, never re-executes.
Method diagnostics log only known method names or fixed `unknown method`, never raw parameters or
unregistered names. Handler errors return the original failure text with the supplied code and optional
structured details. Replayed failures preserve the same response.

## Outbound backpressure

Each JSON socket has a 256 MiB outbound buffer limit; `CreateServerOptions.outboundBufferLimitBytes`
overrides it for focused transport tests. Replies larger than Bun's default 16 MiB buffer remain
deliverable, including replies queued behind them. The inbound frame limit is independent.

All JSON replies and pushes use `socketSend.sendOrQuarantine`, including subscribed fan-out,
owner-addressed MCP/search output and terminal writes. A buffered send remains live. A dropped frame
quarantines that socket with one local `WS_SLOW_CONSUMER` warning and prevents further sends. The host
closes only after its existing buffer drains, keeping the disconnected-client replay reap from starting
early. A socket still stuck after 30 seconds is terminated. Other sockets keep receiving their own
frames. The dedicated speech socket retains its separate binary relay.

`HeldSnapshots` retains only the newest unsent full assistant partial or tool-result snapshot per
session/stream on a backpressured socket. Drain and the periodic reconciler flush it even if its producer
emits no more events. Same-session non-snapshot events, normalized state and interaction frames flush
that session's held snapshots first; their original SDK `runId` and monotonic `seq` remain intact.
Fan-out still checks channel subscriptions, protocol floors and projectless-chat visibility. Session
deletion, socket teardown and quarantine discard held snapshots. Terminal output resumes only after
snapshot flushing no longer waits on the socket buffer.
Held storage has one frame per pending stream key and no separate byte budget.

## SDK session wiring

`session.stateList` coalesces full workspace scans through `trailingSingleFlight`. Requests arriving
during a scan share one trailing scan rather than the already-running result, so state changed just
before a request is not overwritten by an older scan. Only one scan runs at a time, including at its
completion boundary; a failure rejects its own callers and does not block a queued or later scan.
The completed scan keeps its slot until a queued scan starts, so promise continuations cannot race
that queued launch and start another scan alongside it.
The shared scan covers every workspace; each caller's projectless-chat visibility filter is applied
after it resolves. There is no retained result cache.

The host injects workspace-to-project and session/event/interaction publishers into the single agent
module. `session.event` includes session/run IDs and monotonic `seq`; initial message snapshots include
an `eventSeq` watermark. Approval cards use `session.interaction`, and replies carry session/run/tool/card/
revision ownership. Reply handlers attach the owning persisted session before processing, so identical
completed receipts replay after restart without prior client hydration. Missing, closing or mismatched
workspaces reject replies before continuation. SDK objects, full checkpoints and private keys remain on the host.

`session.setSandboxMemory` changes the memory opt-in for an idle Sandbox chat without a Handoff
graph. The public state contains the opt-in. Session storage owns the archive.

The event publisher feeds `TurnTracker` and emits the same application event to clients. Turns retain
actual before/after worktree snapshots; shutdown drains a still-recording receipt. Workspace watchers
publish real file changes, re-anchor reviews and invalidate search. Repo metadata changes update the
workspace HEAD/branch and invalidate branch review; watcher startup seeds HEAD conservatively.

`session.prompt` is acknowledged after accepted input, with a bounded acknowledgement window for an
immediate failure; model/tool failures after admission appear through the session stream. Workspace
kickoff returns its newly created chat after synchronous prompt admission, without waiting for the
model round. Stop delegates to agent cancellation and completes after owned execution cleanup.

Stage-2 queue, steering, compaction and recovery operations call the durable session owner. Stable input
IDs survive wire replay; queue mutation addresses the input ID. Stop preserves queued input and completes
after cleanup. Compaction carries an operation ID, and approval replies bind the tool call as well as the
interaction. Stage-3 controls use the SDK session owner. MCP configuration, validation,
per-entry approvals, OAuth, status and cleanup remain real
services through `mcp.*`. `provider.loginReply`/`provider.loginCancel` serve only owned MCP OAuth flows;
obsolete model-provider login routes remain absent. Skills catalog/trust/enable and child configuration
routes persist their actual settings. `session.getCommands` reads the current admitted Skill commands.
`session.reloadResources` validates an owned idle session, reconciles MCP and rebuilds the current SDK
tool graph before acknowledging success. Busy, pending-approval and recovery states reject reload.
No empty success snapshot, compatibility API, pi runtime, Central, telemetry or survey route remains.

Host injects the own-credential authorization resolver, project policy, addressed OAuth/status publishers,
project tool-grant writer and per-session MCP cleanup. Project grants bind the selected tool to its
approved command target or URL; the SDK consent owner rechecks the current configuration first. Trust/config mutations await probe cancellation and transport closure
before reconciliation. User MCP config changes and watched `.designrail/mcp.json` changes reconcile
under the current trust/fingerprint policy. Session detach waits for resource cleanup; disconnected
client reap cancels only that client's MCP login. Shutdown awaits cleanup before writer-lock release.

## Workspace, terminal, review and settings composition

`project.move` validates both repository identities before updating host-owned project order. The Chats
container is refused at either end. Every changed rank publishes a full `project.updated` snapshot;
clients derive the rail from pushes and never apply replayable move responses.

The host retains project/worktree creation/opening/switching, Git/PR operations, file reads, Diff,
terminal tabs, settings, history/search and prompt-template CRUD. Projectless chats are refused at
repository-only doors before Git work. A chat being deleted or pending retry cannot attach a session
or terminal. Creation handoffs reserve the default process-free terminal before clearing their marker.

State reports running, accepted terminal input and actual HEAD movement stamp workspace activity.
Empty terminal chunks and chunks made entirely of complete focus reports (`ESC[I` or `ESC[O`) still
follow the PTY write path and leave workspace activity and its coalescing mark alone. Mixed input
and partial reports count as activity. Viewing a row or reading a result leaves activity alone.
Settling updates the record. Removing tears down the workspace. PR
mutations reactivate a workspace before network work and bind returned review identity to the branch
actually used. Branch status measures the push repository for split origins, reporting unknown when
that target cannot be read. Listing/five-minute maintenance refreshes mutable PR states with bounded
concurrency; idle-settled rows are paced at 30 minutes, user-parked rows are left alone. Detached
maintenance failures are logged and cannot become unhandled promises. The periodic pass checks a Default
workspace on a feature branch, including previously merged and closed reviews. An SDK `agent_settled` event
requests a fresh lookup for that workspace. Overlapping settlements coalesce into one trailing lookup.
The host checks the current checkout before assigning a reliable result. Unavailable provider data leaves the
last review in place. The host injects the managed-worktree root from the current settings for each new creation.

Host composes review sends with agent sessions and serializes review/change operations per workspace. A chat card or the reviewer’s explicit destination supplies the existing session ID to send the selected drafts together. An unavailable explicit destination fails before drafts change status. A send without a destination follows the existing file discussion routing.
Files tree `fs.copy` (on the destination workspace) and `fs.delete` use the same change lock as
`change.revert`/`change.undo`. The agent stays live; filesystem per-step identity checks and Changes CAS
guard concurrent writes. Successful copy/delete explicitly invalidates every written path or a deleted
folder as an unlisted subtree through `watch.notifyWorkspacePathsChanged`, including watcher-ignored paths.
SDK Todo/Spec Graph tools use their existing stores. Resource routes read owned command logs and child
transcripts; historical message text grants no access. History
scope labels/readers are injected by host, as are search readers and filesystem preflight checks.
Settings changes persist in their owner and broadcast a full merged config. Layout/focus/placement
stay frontend-local. Native actions remain in their own services rather than agent/Git/PTY execution.

Terminal path lookup checks the caller's PTY attachment before and after resolving a bounded batch. The
foreground and shell working directories and the worktree root provide lookup bases. Only existing files
and folders owned by that worktree become links. Path lookups leave activity unchanged.

Terminal output uses addressed sends, bounded batching and a backpressure latch. Drain is the fast
resume path; a one-second reconciler also resumes latched clients whose buffered byte count is zero,
covering sleep/lost-drain cases. A disconnected/replaced socket cannot resume another client's output.
Broadcast channels must be subscribed at open. Terminal data/exit/detach and search results are
addressed rather than broadcast. Session/project/workspace/settings/review/turn/theme/font/locale
channels use their injected owners, keeping all cross-module wiring here.

## Validation and tests

`boot.test.ts` covers ports, SPA, writer refusal/release/startup failure, environment policy, update
single-flight/lifecycle and shutdown. Route tests cover byte caps, security headers, symlinks and real
streaming. Chat/workspace tests cover ownership, delete races, record recovery and Git limits. Turn
shutdown tests hold an unfinished receipt to verify draining. Handler tests preserve actual workspace,
Git, PR, template and send behavior; retired service assertions are removed with their implementations.


## Preserved agent-facing application services

`titleTool` keeps naming as an application service with explicit dependencies. Automatic naming uses
`renameSession(...,{onlyIfUnnamed:true})` atomically, so an existing/manual chat title is retained.
Workspace names are set once, are bounded at word boundaries, and retain the pending branch-move
ownership rules for detached or externally switched HEAD. The host injects these services into the SDK
title tools and resets the injection during teardown.

`workspaceTools` keeps open-project/model selection, image/file attachment preparation, self-contained
kickoff prompts, creation cancellation/error reporting and bounded status/final-message rendering.
Its default dependencies use current application/SDK services and its focused tests inject those same
capabilities. A projectless chat must select an open repository; the Chats container is excluded.

`continuations` binds each Continue gesture to its source chat and target open repository. Concurrent
gestures for the same target join; another target is refused until settlement. A durable custom host
message asks the source SDK agent for a bounded summary, queued after running work. Only the bound
source session's grant-bound `continue_in_workspace` call may create the target workspace and its SDK
chat. Its host-owned run input ID must match the bound request's operation ID; an older queued request
cannot fulfill a new gesture after restart. The existing creation owner receives cancellation; source, target and grant are rechecked across
awaits. Parallel calls join one apply. A failed attempt can reuse its surviving workspace on Retry.
The target receives a custom handoff message rather than a fabricated user turn. The source's
`continuedTo` link preserves successful status across restart; unfinished operations become unknown
and require a fresh user gesture. Stop or a settled source without a summary fails the operation.
The host broadcasts phases, clears held operations during teardown, and retains no Pi execution path.
The host saves the destination link before target input admission and records delivery on that link before publishing the started phase. Recovery reads that receipt. If the receipt is missing, recovery checks the target session for the same operation's handoff. An unavailable target leaves delivery unconfirmed. A status read never resends a summary. A pre-link cancellation removes a newly created
unused session; it preserves an already-published workspace that another client may have edited and
reports that Retry reuses it. The shared chat-start helper performs the same unused-session cleanup
when a creation claim is revoked, without replacing the original failure if cleanup fails.

`requestReview` consumes committed typed review output, stamps host identity, normalizes finding/reading-order paths, rejects
model-supplied host-only fields, retains item-title lookup across all plan collections, and result text that
respects blocked approvals and the automatic-fix budget. Host startup installs the review/resolve tool
handlers and failure publisher. `todo.startReview`, `todo.reviewAll` and `todo.requestFix` validate the
parent session's workspace and invoke the same review owner. Artifact settlement triggers eligible
automatic re-review. Shutdown clears these injected handlers and publishers. The independent reviewer,
findings and compensation contracts live in [planReview.SPEC.md](planReview.SPEC.md).

The host publishes owned resource lifecycle changes and routes parent-addressed child approvals through
`attachApprovalOwner` before applying the original interaction receipt.

## Workspace artifacts

The composition root maps canonical SessionEvent start/settled/tool boundaries to artifacts, retaining producer IDs while using getSessionOwnerId for openable parent-chat attribution. Agent start prewarms the existing watcher. Filesystem nudges feed the same artifacts owner, which publishes pathless workspace.artifactsChanged at capability125. No extra watcher or execution loop is created.

artifacts.list/restore/discard require live open workspace ownership; restore/discard and fs.rename use the existing workspace change lock. Cross-workspace fs.move locks both IDs in sorted order, emits source subtree/destination invalidations and marks successful user removal. Workspace/chat record deletion precedes kept-store cleanup. New mutation parameters are validated before side effects.

The artifact event mapper projects canonical session messages and tool results into the workspace artifact index. Child tools retain an openable parent chat owner.

`fs.reveal` resolves an existing entry in the named worktree before opening the host's file manager.
The workspace's containment rules apply to the full symlink chain. `fs.openExternally` (v135)
resolves the named workspace's contained real path, rejects missing and non-regular files and hands
the file to the host's default application. Both methods enforce the worktree's Git metadata
restriction and use the request's workspace ID.
