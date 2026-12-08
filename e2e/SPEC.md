---
id: module-browser-e2e
type: module-design
status: active
title: Browser E2E harness
parent: architecture
depends-on: [module-server, module-web, module-cli, module-desktop, module-shared, module-artifact-tests]
references: [module-ci-release]
tags: [testing, playwright, e2e]
---

## Responsibility

The real-browser system gate for DesignRail's host/UI integration: build the shipped web client, boot an
isolated host, seed real git and persistence fixtures, drive Chromium and scoped WebKit specs
through the wire, and clean up every machine-global resource it used. The default suite excludes provider-backed `@agent` tests; those remain
explicit, authenticated, on-demand runs.

The workspace settings case in `workspaces.spec.ts` uses the host folder picker, creates worktrees
before and after changing the directory, and checks both locations through Git and the filesystem.

## Execution model

`structured-review-compatibility.live.spec.ts` enters only through `e2e:agent`, with retries zero and
one worker. The server-only fixture uses the actual fixed Plan-review schema and configured Go model.
It runs nonstream then stream, no tools, maxTurns 1, cap 512, model timeout 30 seconds, case deadline
45 seconds, tracing disabled. An explicitly supplied frozen-source manifest and shared ledger are
mandatory. Current-shaped ledgers require `batch_start`: zero for fresh offline compatibility fixtures (cap five),
or five for the authorized follow-up with a lifetime cap of 25. The follow-up retains the original five
entries once and admits at most 20 new host requests; compatibility remains the first two historical
entries and is not repeated. An exclusive atomic reservation precedes transport. Historical entries
cannot be finalized again, and their prefix hash must survive every ledger update unchanged. A failed
or unfinished new reservation blocks further requests. Stop revokes admission, aborts and awaits cleanup. Evidence allowlists
request/status/usage metadata and fixture outputs; credentials and private RunState are never saved.

`structured-review-host.live.spec.ts` is the single later integration case. It reuses restart-host
isolation and launches normal `dev.ts` with the test-only `structuredReviewAdmission.ts` preload.
All outgoing host fetches pass shared ledger admission. Unexpected helper/schema/tool traffic fails
before transport, and a non-fresh follow-up ledger is rejected. Initial/final counts use `batch_start`
and `request_cap`; the refreshed UI proof also verifies that the historical prefix hash did not change.
A 30-second per-request AbortSignal remains active through SSE consumption;
the owned case deadline is 45 seconds. Native streams pass original bytes incrementally and hold the
chunk completing a terminal event until its safe receipt is committed. The public Plan review entry
must execute a real read, commit the exact typed message, normalize/persist business effects and show
the same child/Plan result after refresh. Transport compatibility, semantic review quality and full
product acceptance remain separate claims. The no-agent Plan-review fixture covers read-only typed
child display and refresh without model calls.
The host case checks refreshed Plan review flags and its verdict badge. It attaches allowlisted phase,
child/binding/read-effect and business-result evidence in `finally` before disposing its fixture data.
RPC-seeded projects are expanded with the existing project-tree helper before workspace selection.
The Plan rail opens its plan-page action explicitly; Resources inspection returns to the parent chat tab.
Setup phases also write an allowlisted proof file synchronously, so a test timeout retains its boundary
even if asynchronous cleanup cannot finish attaching evidence.

`E2eWire` acknowledges every consumed success or error response with the existing `{ack:[id]}`
protocol receipt. Long observation loops must release those host replay entries. The no-agent workflow
browser regression consumes 600 successful reads and 600 failed reads on one connection, exceeding
the replay capacity on either path without invoking a model.

Synthetic `session.event` replays allocate sequence numbers in the same order as their emitted steps. Sequence numbers increase across successive replays of one session; each session has its own counter. Start events precede deltas and the matching final message retains its stable ID. Sampling assertions retain their geometry and minimum-observation thresholds rather than compensating for replay events discarded by the client's sequence watermark.

Dialog containment retries the complete bounds/text/overflow measurement for at most two seconds after resize. This lets the dictation overlay's resize observer run its scheduled animation frame; containment tolerances and all geometric assertions remain unchanged. Persistent overflow still fails.
Chromium and WebKit also check pixel alignment for Settings and Create workspace at an odd viewport
size. Settings alignment includes the navigation and content pane edges.

The anchored approval's nested argument-scroll test clicks its focusable argument list before scrolling
it. This reveals the list and yields automatic attention to user intent; the outer transcript may be
shorter than the full prompt. The final argument must still satisfy the original viewport assertion.

Per-test isolation is `resetState()` in `fixtures/app.ts`: it clears the host's `projects.json`,
`workspaces.json`, every chat in `chats.json` and the `chats/` folders, turns, reviews, worktrees and application JSON
sessions, and resets the fixture repository, so a chat without a project created by one test never
reaches the next. Cleanup first disposes owned session IDs and force-closes every terminal in the lane's
persisted catalog through the real wire. It runs even when there are no agent sessions, before deleting
workspace records or working directories, and a rejected cleanup aborts the reset. Closing a browser does
not close its PTYs; omitting this cleanup leaves shells in deleted working directories across test cases.
Cleanup does not parse historical fixture content. Normal session reads stay strict. The Chats container the host ensured at boot is kept (an empty `chats/` root and the
record), because a fresh install always has it: a cold start in a test is the cold start a user gets.

`bun run e2e` is the complete no-agent gate. It builds the web bundle once and runs machine-adaptive,
process-level Playwright shards. A shard owns one host and one Playwright worker; serial execution inside
that lane preserves the suite's destructive reset semantics, while lane-qualified state and ports make
lanes independent. The runner lists the selection once, in parallel with the web build, and deals the listed
tests round-robin to the lanes through Playwright's `--test-list`; the parent runner merges their blob
reports into one normal result. It also merges shard failure ids into Playwright's root last-run file,
so `--last-failed` remains a valid serial repair loop. No-agent coverage is identical whether the count
is one or many. On CI, a test that passes on retry leaves its title in `FLAKY.txt` beside the HTML
report. Source, binary and desktop jobs upload the report after a failure or a retry-only pass.
Sharded source runs generate this marker when merging all lanes.

The automatic count is half the available CPU parallelism, clamped to 1–8. Developers may explicitly
select 1–16 lanes; `e2e:serial` is the stable debugging fallback. A focused invocation carrying Playwright
arguments defaults to one lane unless its shard count is explicit, so an iteration on one spec stays cheap.
CI splits the suite across machines with `THINKRAIL_E2E_JOB_SHARD=k/N`: the invocation runs slice `k` of
`N`, and its local lanes subdivide that slice, so the union of all jobs is exactly the suite whatever
lane count each job picks. Shards are dealt, not cut: a job takes every `N`th listed test from
position `k`, and each of its `L` lanes takes every `L`th test of that slice. Playwright's own `--shard` splits the
alphabetical list into contiguous equal-count blocks, which put the heaviest specs together in the first
block and left that shard minutes behind the rest. Dealing spreads every spec across all shards, so lanes
balance without recorded timings that would drift. A test list selects by file and title path, so listing
rejects a title it could not select exactly once (a duplicate or prefix title path, a title with `›`, a line
break or surrounding spaces) instead of risking a skipped or doubled test. Listing also forbids `test.only`:
a dealt list would otherwise run every test a lane was given. A spec in serial mode (`describe.serial` or
`mode: "serial"`, found in its source) is one unit: all its tests go to the same lane in file order, since
its steps share state (`voice-input.spec.ts` installs voice once for the tests after it). The runner owns shard selection; an explicit
`--shard` argument is rejected whenever a job slice or more than one lane is in play.
Every public browser E2E runner owns one process-lifetime idle-sleep assertion on macOS before setup or
build work begins; source, agent, full, binary, and desktop modes all receive it. The assertion uses the
system `caffeinate` executable with idle-system-sleep scope and the owning runner pid, so display sleep stays
available and abrupt owner exit releases it. A private inherited owner marker makes composed full-run phases
reuse the parent's assertion rather than multiplying helper processes. Other operating systems are a no-op,
and a macOS host that cannot establish the assertion fails before spending test time.
Direct no-agent use of the Playwright config remains self-contained and builds the web app when the shard
runner has not already done so. Real SDK execution enters through the public `e2e:agent` or `e2e:full`
runner; direct live-mode test execution is rejected (while `--list` remains available), because the public
runner must own the build before giving Playwright its credential-stripped environment. Standalone agent
runs always build outside `--list`; ambient skip-build cannot suppress that phase. Only the full runner's
post-build internal readiness marker may select the already-built agent plan. The plan then adds both
skip-build and a dedicated live-runner authorization marker to the Playwright environment; live
execution requires both, so skip-build alone cannot bypass the public runner. A focused `e2e:full` invocation
lists the selection independently in no-agent and agent mode, runs only phases with selected tests, and fails
when neither mode selected anything; the argument-free full gate and its two-phase `--list` behavior stay
unchanged. The no-agent, agent, and full runners own the trees they launch. When full composes a phase runner,
an internal parent-owner marker leaves full as the only signal manager; standalone no-agent and agent runners
retain ownership. On POSIX, the owner snapshots every descendant PID with its safe non-runner process group,
forwards SIGINT/SIGTERM to each tracked group exactly once and individually only to PIDs without such a group,
then force-kills those same non-overlapping targets after a bounded grace even if the root exited. Windows
first snapshots and retains
descendant PIDs through PowerShell's `Get-CimInstance Win32_Process`, gracefully falls back when unavailable,
and uses `taskkill /T` before a root fallback; force targets every retained PID with `taskkill /T /F`. Managed
roots are process-group leaders only on POSIX. On Windows they remain non-detached with `windowsHide: true`,
so their ordinary Playwright, host, and build descendants inherit a nonvisual console instead of allocating
visible console windows; Windows tree termination does not depend on detachment. Unit coverage pins only
this platform-to-detachment selection; native window visibility is verified with a manual Windows console
probe. This guarantee does not extend to the separate binary or desktop artifact runners. Tests for primary-modifier
chords read the page's browser-reported platform through one fixture helper and inject Meta on Apple or
Control elsewhere; hard-coding the runner host's modifier would exercise the wrong product branch under
browser/platform emulation. Keyboard label assertions read the same page platform. A tree test waits
for an expanded folder’s child to mount before navigating into it.

Project opening and checkout may take up to 15 seconds before the first workspace row or chat tab appears.
A rail control that the app can reveal on its own is checked again after a click. Terminal input waits up to
three seconds for a shell prompt after attachment or interruption, then types even if a socket reconnect
lost the prompt.

Provider-backed browser tests (`e2e:agent`) use one serial SDK host and the accepted OpenCode Go /
`deepseek-v4.1-flash` model. The public runner builds first, strips ambient model credentials, then
loads its explicitly supplied owner-readable temporary configuration and injects that one live key.
No Central extension, pi credential reader or fake OAuth provider is initialized. The host uses the
same hermetic executable path as the default suite. The separate `test:workflow-helpers` lane runs
pure helpers without browser global setup/teardown or model calls; it is not live workflow acceptance.
The compiled-binary and
packaged-desktop suites remain distinct artifact gates. Each has one lane-free, non-overlapping namespace
per machine; any artifact run and `e2e:serial` still run sequentially in the same worktree. Artifact
runners take the same `THINKRAIL_E2E_JOB_SHARD=k/N` and deal their slice the same way across CI machines,
each booting its own artifact host; the desktop runner lists while its host starts. A passed-through
Playwright `--shard` still works for local use. A future launcher or
deployment adds another host adapter for this same suite, never copied feature specs; shared behavior is
therefore proven through every composition root.

Stage 1's live acceptance checks the actual selected-worktree edit, bounded test command, real Diff,
approval/reload and Stop behavior. MCP configuration, SDK management connections and OAuth, Skills catalog/trust CRUD, and preserved subagent configuration are Stage 1 surfaces. Session recovery and compaction belong to Stage 2; model-visible Skills/MCP tools, Plan automation, workspace handoff, background commands and child execution belong to Stage 3. Their retired execution assertions do not
become successful empty responses or alternate old-provider paths. Historical cards, template
composition and valid workspace/editor/Git/PTY rendering remain current browser checks.

`workflows/routing.live.spec.ts` checks the ten preserved routing branches through real SDK sessions:
workflow selection and successful Skill-read order, direct work, setup dispatch and a declined offer.
It uses the same isolated browser host, current wire interactions and deterministic budgets; final
message snapshots and git differences decide success. The pure workflow-helper suite remains excluded
from browser discovery. The workflow module owns the shared seeding/turn-driver contract.

`workflows/importing.live.spec.ts` uses that same host and driver for existing-code imports with
accepted durable docs, no durable docs and declined adoption. Native choices and per-call approvals
lead to checks of actual draft Spec files, module/dependency links, original prose and untouched input
files. Each proof retains pre-answer no-write observations, full final artifacts and graph validation;
Git effects are measured from the retained seed commit even if owned TODO completion commits them.
The workflow module owns the detailed importing contract and its bounded full-import budget.

Stage 2's focused live gate is `raildesign-stage2.live.spec.ts`,
`raildesign-session-restart.live.spec.ts` and `compaction.live.spec.ts`. It checks queue and interaction
hydration, steering before follow-ups, concurrent approval retries with one real effect, question
answers, saved approval/queue continuation after host SIGKILL, completed-effect receipt replay after a
second restart, and summary fact recall with the full transcript retained. The restart scenario owns
the existing separate restart data/port namespace, launches the real source host with the same hermetic
PATH and isolated home, and waits for stale writer ownership to expire. It never changes the shared
browser suite host or reads developer credentials. Focused live checks use only the protected test
configuration supplied to the public agent runner. They do not run the complete live suite.

The same restart spec tests Sandbox approval and retained memory on Unix-local hosts. One case
compares the pending approval before and after a crash. It repeats the completed approval after
recreating the test file, then injects a started effect to check unknown-result recovery. The memory
case waits for a committed SDK archive, restarts the host, and reads the saved summary through
`read_memory`. Files and Diff must both show the newer worktree file. The no-agent Sandbox settings
case checks opt-in and refresh without starting a model.

## Repository cloning

`clone-project.spec.ts` clones disposable local `file:` repositories through the Welcome and rail menus,
checking shallow/full history, project-home adoption without an agent, destination collision protection,
URL correction, the host's destination and URL refusals worded in the interface language (Russian), the
parent picker, preview gating and old-host hiding. Cancellation UI coverage holds a
wire reply to prove that an ack does not unlock the form before cleanup completes; real process teardown
and cleanup are exercised separately by the projects and subprocess unit tests. No production Git
credentials or remote repositories are used.

`mcp-approval.live.spec.ts` is the focused provider-backed MCP consent and execution gate. It uses
isolated SDK fixture configuration; offline connection, error and approval tests do not substitute for it.
MCP tool-card browser fixtures validate owned output reads and Settings actions without executing a model.

Retained workspace behavior uses three focused SDK live probes: `workspace-tools.live.spec.ts` checks a
separate persisted worktree and SDK chat, status and navigation; `chats-continue.live.spec.ts` checks the
source summary, destination handoff, persisted link and refresh; `todos-plan.live.spec.ts` checks that a
manual task wakes the owning agent, reads the plan and completes the task without displaying an internal
control message. `chats.spec.ts` checks the repository picker and cancellation without a model call.
`continuation-state.spec.ts` mounts saved cards, restores completed links through the actual status
handler, and checks lost-operation Retry sends the source workspace and target project; only that retry
reply is held by the test, so the no-agent suite cannot start a model.
`agent-guardrails.spec.ts` seeds a stored chat with a withheld tool result, a rejected call and a
guardrail stop, and checks both tool notes and the distinct stop text before and after refresh. It
starts no model; guardrail execution is covered by host `sdkGuardrails.test.ts`.
`agent-handoffs.spec.ts` seeds a stored SDK Handoff chat (graph snapshot, accepted owner, transfer
receipt and row, attributed messages) and checks the transfer row, the current-handler indicator and
message authorship before and after refresh. It starts no model; live transfer, authorship and
live/restored agreement are host and store unit tests, and provider evidence is a separate live gate.
`agent-handoffs.live.spec.ts` is that gate: through `e2e:agent` only (retries zero), it seeds a fictitious
`analyst` definition and a personal `handoffs.json`, launches restart-isolated `dev.ts` with the test-only
`handoffAdmission.ts` preload, and checks root -> analyst SDK transfer, the analyst's attributed answer, a
second turn kept by the analyst without a new transfer, and the same handler/transfer/authorship after
refresh. The preload sets the shared retry owner to zero retries for that host and reserves every outgoing
fetch in `RAILDESIGN_HANDOFF_LEDGER` (`request_cap` 8, `batch_start` 0, phase from the spec) before
transport; a request past the cap, an unexpected request or a failed response is refused and stops the run.
The spec requires three remaining requests before starting and writes response IDs and counts to
`RAILDESIGN_HANDOFF_RESULT`.
The resource probe in `mcp-approval.live.spec.ts` calls the three resource tools against the same owned
stdio fixture, then checks the stored result and browser state after refresh. Transport and access
removal regressions use local stdio and HTTP servers in the unit suite.

## Chat resource controls

Stage 3 connects the existing background-command, subagent and MCP resource UI to owned SDK host routes.
`chat-resources-wire.spec.ts` checks an actual empty catalogue and history, missing command output,
not-found controls, parent ownership and no authority from historical process text. It also exercises
idle Skill reload through the real host route. `chat-resources.spec.ts` checks catalogue hydration,
empty inspector, reload and usable phone composer focus. Metadata stays current while the inspector
is closed. Detail reads and controls remain bound to host-reported resources.

The dock folds at any active count and keeps that choice across the inspector; a docked question folds
the rows. MCP server selection shows its status and this chat's calls, using owned transcript fixtures
for browser presentation checks and the existing MCP card for expanded call details.

Props-only inspector/dock/detail rendering remains covered by `resources/resources.test.tsx` and
projection ownership, failures and controls by `useChatResources.test.ts`. Those checks cover markup,
selected state and bounded data behavior. Browser and focused live gates separately check compiled
UI behavior and real SDK tool effects. `mcp-settings.spec.ts` keeps real configuration, approval,
connection, error and secret-masking coverage. `skills-switches.spec.ts` and `other-agent-skills.spec.ts`
keep catalog, trust and switch behavior. `subagent-settings.spec.ts` uses the actual switches and limit
inputs and verifies authoritative pushes, persistence, inheritance, range validation and phone geometry.
Read-only historical cards remain separate from live resource authority.

`templates-compose.spec.ts` checks that admitted Skill commands appear beside prompt templates.
`skills-switches.spec.ts` verifies that the idle reload control is enabled and no unavailable-execution
notice remains; `other-agent-skills.spec.ts` retains the catalog and trust checks.
The Skills portion of `chat-resources-wire.spec.ts` checks model selection, actual idle reload, its success
notice and the refreshed command picker through the real host routes.

The browser fixtures write complete application-owned JSON transcripts, never append pi JSONL to a
session JSON file. Optional pending state is explicit fixture data for rendering, not evidence of a
live run. Renderer tests preserve tool details and stable identities, and keep model execution claims
separate from layout/keyboard/historical transcript claims.

Native wheel probes target the actual transcript viewport again after clicking a floating Latest
button; a pointer left at a removed overlay is not evidence of a gesture delivered to the scroller.
A restored-tab reading probe first verifies the saved visible row and its offset, within the existing
2 px tolerance, before sending its wheel input. An active tab can still be at the transient zero origin
while its reading anchor materializes; a latest-directed wheel there correctly rearms following.
Separate held-frame coverage sends real scrolling during pending restoration and verifies the reader's
new row and offset survive frame release, so waiting for restoration never replaces the user-wins check.
A probe that interrupts a Latest return clicks and interrupts in one task, moving from the current
position: resetting `scrollTop` without a scroll event can make the hook's observed delta zero when the
return's first frame happened to cover exactly the probe's step, so no detach is seen.
Disclosure-anchor probes place the complete header below the real sticky breadcrumb before asserting
fixed-position behavior. Intersection with the scroller alone does not prove that a header is unobscured.
Programmatic disclosure-anchor probes activate inside the sampling evaluate, so the first post-change frame
is always measured, and a disconnected anchor fails as a remount instead of reporting a detached node's zero
rect.
Pierre surfaces paint plain text first and replace their rows when the worker's highlight lands, which
is late on slower hosts such as the compiled-binary and packaged-desktop artifacts; pointer probes wait
for highlighted tokens (`pierreHighlightedTokens`) before measuring or dragging rows. The plain pass
already colours every token with `--code-foreground`, so a highlighted token is one coloured by any
other `--code-` role: matching the plain pass let a probe measure a row the highlight then replaced.
A following probe that lets actionability scroll an off-screen transcript control into view first
waits for the chat to settle (`waitForScrollStability`: `data-scroll-moving="false"` and unchanged scroll
geometry across frames; `clickTranscriptControl` settles, then clicks). That scroll is not reader input,
so an active placement motion restores the latest edge; on slow runners the restore lands between
mousedown and mouseup, or puts a preview iframe under the pointer, and the click is lost while the action
reports success. Settling cannot stop a motion that later growth starts, so the probe first waits for the
control's own content (a preview's frames or notice), and a click after a dialog waits for it to hide.
`visualize.spec.ts` and `tool-file-links.spec.ts` click every transcript control this way: a file card's
fixed-height preview is taller than the transcript beside the default bottom terminal, so its toolbar
sits above the fold at the latest edge, and each tool-step expansion moves the edge a following chat then
animates to.
An anchored approval can be taller than the transcript beside the bottom terminal. Its reveal starts
from the chat's current position, so a pending placement can show the end of the prompt while a
settled chat shows its question. The long-input test in `extension-dialogs.spec.ts` settles the chat
before asking and again before measuring, then brings the argument list into view and scrolls to its end.
When workspace entry opens a chat with a pending questionnaire, the questionnaire claims focus and
reveal at once. Workbench shortcuts pressed afterwards are user input, and the card yields to them.
Questionnaire attention coverage therefore closes and reopens the chat after arranging the workbench.
Question keyboard coverage checks that a narrow tab strip reveals the active page without moving the
transcript. Right Arrow on the last page reaches Submit after a choice, or asks for a choice while
leaving the current control focused. The coarse-pointer scenario covers focus already inside Other
when the page changes.
Showing a side or the bottom focuses its selected tab (its edge-rail control when no tab renders) one
animation frame after the region renders; a probe that then focuses inside the shown region first waits
for that endpoint, or a late frame moves focus away from the probe's target.
A context-menu reveal then restores the opener when Radix's focus scope unmounts; the next programmatic
focus waits for that final return rather than the revealed tool's transient focus.
Monaco wheel probes reach the editor through an actionability-checked `hover()`, never a measured box:
a box read before the editor's layout settles can be a stale one whose centre lies under the left panel's
resize separator. Each CDP wheel event scrolls Monaco 50 px whatever its delta (one synthetic tick), so a
probe that must scroll an element out wheels until it observes the element gone rather than sending one
large delta.

## Render profiling harness

`bun run perf:render [--runs N] [--out file] [--cpu N] [--scenario a,b] [playwright args]` is an opt-in
measurement run, never a gate. It builds `apps/web/dist-profile` (see [[module-web]]), boots the ordinary
isolated host on it through `e2e/playwright.perf.config.ts`, and runs `e2e/perf/*.perf.ts` — a pattern the
default config does not match. It uses the worktree's serial lane (port block and state dir), so do not
run it alongside another serial E2E run in the same worktree. Defaults: 5 runs, output
`$TMPDIR/thinkrail-render-profile.json`. Unknown `--scenario` names fail before the build. A failed
Playwright run writes no output, so the last good file survives.

- **Collection.** An init script installs a minimal `__REACT_DEVTOOLS_GLOBAL_HOOK__` before React loads,
  which puts the root in profile mode. Each commit walks the fiber tree DevTools-style (descend only into
  re-rendered subtrees) and records, per component name, commits, self time (`selfBaseDuration`) and
  inclusive time (`actualDuration`, not double-counted for nested same-name instances). Unnamed components
  are labelled by their nearest named owner. Hooks report under their host component. Labels are bundle
  function names: a `$N` suffix marks a name the bundler renamed to avoid a clash (`Markdown$1` is
  react-markdown, not the app's `Markdown`). A named subtree
  (`markdown`: roots `AssistantMarkdown,Markdown`, override with `THINKRAIL_PERF_MARKDOWN_ROOTS`) sums the
  self time and renders of every component under its outermost root, so any markdown engine is counted.
- **Timer precision.** The harness adds COOP/COEP headers to documents and scripts through `page.route` so
  the page is cross-origin isolated (5 µs timers, not 100 µs); the measurement browser disables Chromium's
  local-network-access check, which otherwise blocks the WS from a fulfilled document. A run fails if the
  page is not isolated, or if no profiled commit with nonzero duration was recorded since load, which means
  the host serves `dist/` instead of `dist-profile/`.
- **Scenarios.** Chat streaming seeds a persisted transcript and replays a deterministic Pi event stream
  (`text_delta` chunks, tool calls, `partialResult` updates, `agent_settled`) into the browser at the
  wire seam with fixed pacing; this measures client rendering only and is not evidence of agent behavior.
  Region toggles fold and unfold a right tool group, hide and show the right side, and hide and show the
  bottom over a seeded transcript with a live terminal; it exists to catch a shape change that remounts the
  center or a neighbouring pane (a regression shows up as `ChatView`/`Markdown`/tool-panel mounts rather
  than a handful of chrome updates). Live file edits rewrite a worktree file under an open file tab. Large
  diff opens a 3,000-line Pierre diff and wheel-scrolls it. Runs interleave scenarios; the runner reports
  medians and run-to-run spread.
- **Heavy scenarios** (only with `--scenario`; the default set is the four above). `long-stream` replays one
  ~26k-char seeded markdown answer (headings, nested lists, ts/py/bash/json fences, a GFM table, mermaid) in
  10–60-char deltas every 15 ms; `long-stream-xl` is the same at ~100k chars. `parallel-agents` opens 20
  persisted chats as tabs in one workspace and interleaves 20 replays; `background-agents` streams the 19
  hidden tabs while the visible chat stays idle, so every commit it records is cost the visible UI pays for
  background work. Both then open a hidden tab and assert its streamed text arrived.
- **Weak machine.** `--cpu N` applies CDP `Emulation.setCPUThrottlingRate` for the measured window only.
- **Extra metrics.** Per run: long tasks (count, total, max), rAF frame gaps (p50/p95/max, dropped 60 Hz
  frames), CDP main-thread task/script/layout/style ms and heap delta, scenario counters (deltas, mounted
  chats), and markdown subtree root renders, self ms, and self ms per delta. Main-thread time includes
  Playwright's `routeWebSocket` relay, so compare it only across variants of the same scenario.
- **Variants.** Run the command from a worktree root to measure that worktree; the output records
  `rootDir`, `gitHead`, `dirty` and `dirtyTreeHash` (sha256 of `git status --porcelain` plus `git diff HEAD`;
  untracked file contents are not hashed).

## Desktop-backed mode

`bun run e2e:desktop` runs the complete no-agent suite against the host embedded in the packaged
Electrobun process. A test-only environment seam keeps Electrobun's required native window hidden on a
neutral local page and publishes the dynamic host origin through a ready file. Playwright is therefore the
only hydrated application client: the native webview cannot take over exclusive terminal attachment or
write shared placement while the test page is asserting it. The desktop adapter writes the control file
only after Playwright finishes, then requires normal graceful application exit. The ready deadline is
30 seconds. If a live launcher times out, the runner records the Linux X display probe when applicable,
reaps the process tree and relaunches once. A second timeout fails after cleanup. An early exit or a
ready-file read error fails immediately.

This is separate from `smoke:desktop`: native smoke loads the actual packaged ThinkRail UI in the system
webview, requires DOM-ready plus host health, and quits through the real Electrobun lifecycle. Linux runs
that smoke under Xvfb with software rendering enabled only in the test environment. The split proves both
the native-window path and broad browser behavior without introducing two competing clients.

**Session state** coverage seeds complete transcript states and drives normalized host blockers/runs to pin
Projects rail presentation: both needs-input and owner-globally unread results render the same static green
attention dot (“Needs attention”), while genuinely running sessions swap the workspace/project identity
icon for the shared `RunningIcon` brand badge in the row's own colour. The rail must not substitute
question/check/result glyphs or a generic spinner. Running alone has no attention dot; queued, hidden/background, and explicitly stopped sessions stay
quiet; a live blocked question keeps its dot while its orthogonal running badge may coexist. Reconnect/restart
snapshots, direct-versus-passive activation, owner-global clearing, and snapshot
retry are covered; live-agent coverage pins `data-running`/`running-icon` (its strokes animate, and stay fully drawn and still under
reduced motion) and coexistence with
`data-attention`/`attention-dot`. These are stable visual hooks rather than alternate state models. The retired `session.activityList → []` compatibility method
remains a focused handler test.

Chat tab attention uses the owning session's blocker or unread completion. Check the target tab and
a neighbouring tab independently so a workspace-level signal cannot pass the per-chat assertions.

**Topbar chrome** (`topbar-chrome.spec.ts`) proves the web side of the desktop title-bar contract without a
desktop: it injects the host-published inset properties (`--window-chrome-inset-left|right`) and the
`data-window-chrome-drag-region` attribute from the test and asserts spacer widths, logo/action-cluster offsets, an
unchanged 40px workbench origin, the header's resolved `-webkit-app-region`, and that Update, quota Retry
and Settings all live inside the `no-drag` action cluster. In a plain browser the properties are unset, so
the first scenario pins the zero-inset, `no-drag` baseline and the theme-token header colour.

Workbench scenarios exercise the normalized frontend-local frame rather than only the pure model: frame
geometry/tool placement survives workspace switches while resource tabs and attention differ; closing a final
resource retains its empty group; explicit group removal rehomes hidden-workspace resources; reload restores
endpoint/surface-qualified local state; a tab initialized with cloned session storage remints its live surface
id and both tabs retain independent frames through reload; a simultaneous second page neither adopts peer
file/terminal/chat placement nor misses the peer-created chat's history-only domain event; custom preset CRUD synchronizes, the local default drives explicit frame Reset, and Apply affects only its page. A pristine or invalid local document starts directly from Balanced, and the suite asserts that no current-layout request exists.

Chat history coverage distinguishes a reconnect in the same page from fresh entry after reload.
Holding the first session list lets a restored tab close before reconciliation and exposes any late
automatic placement that would reopen it or replace it with a historical chat.

Bottom-workbench coverage retains all four alignments with real side-stack ownership of excluded lower
corners, live alignment during side resizing and narrow-width compression, pointer/keyboard persistence of
only the separator-owned side ratio, separator hit areas that leave the preceding panel's scrollbar edge alone, independent height/group resizing, zero-body-space folding with
edge-rail and `Ctrl+F6` restoration, modal-aware visibility chords, PTY continuity while hidden, and process-free default-terminal
reservation. Terminal creation now exercises the host pending-marker handshake plus independent local
placement, not a layout revision or peer geometry synchronization. `tool-rails.spec.ts` covers multiple
sessions per existing pane, independent terminal groups, the pane-cluster rail grammar (clusters mirror
pane order, boundary drops create panes while entry-half drops join one, a tool paints no target on a
terminal strip, the pane-header title drags its tool, an unplaced tool sits dimmed in a trailing cluster),
a terminal pane's selected session surviving fold and reload, linked collapsed regions, keyboard focus without implicit activation, a browser
history workspace switch during a singleton drag, and DOM continuity across shape changes: it stamps the
center tabs, chat input, terminal, Projects tree, and Review panel before each fold/hide/show and asserts
the same nodes survive, which fails if any panel group is remounted. The compressed-resize matrix uses independent cases
with explicit compression assertions, avoiding accidental collapse caused by the rails' occupied width.
`rail-layout-regressions.spec.ts` covers node replacement before bottom measurement, explicit drops into
partially/all-folded destinations (a terminal beside a folded tool pane lands in its own pane), and switch-mid-resize rollback across every resize consumer. It checks
live geometry during the canceled gesture, unchanged persistence, retained DOM, reload, and subsequent
resize usability rather than treating a cancellation toast alone as success. `project-home-chrome.spec.ts`
covers the no-workspace branch: the fresh start screen and Project Home carry the left tool rail and
plain Projects pane header with no right/bottom rail, the rail entry / Hide / `Mod+B` toggle with their
focus endpoints, and rail/header geometry that matches the workbench across a workspace round trip.
`keyboard-regions.spec.ts` walks the Balanced ring with `F6` / `Shift+F6` (from the composer and from
inside xterm), asserting the one `data-region-active` root, its accent line and the absence of any veil
through attributes and pseudo-element styles rather than pixels; the `F6` rhythm (a first press flashes
the frame in place, the next moves and flashes the destination, a click never flashes, the frame clears
on its timer, without its fade under reduced motion); then the focus chords: `Mod+L` from a terminal
(flashing the chat's region), `Mod+0` in the workbench and on Project Home (collapsed pane included),
`Mod+1` / `Mod+2` over a split center,
`` Ctrl+` `` in and back out and with the bottom hidden, `Mod+Shift+E` / `Mod+Shift+G` landing inside
Files in the matching mode, and the palette rows with their chords, run after the palette closes.
`focus-recovery.spec.ts` pins one site per rule of the shell's focus recovery: a deleted Files row hands
focus to the next file in its folder, then the previous; removing an MCP server focuses the next server's
menu and the empty state's Add inside Settings; Enter in a workspace's inline rename returns to the row;
Escape in Plan's add-task returns to its button and Show step focuses the step; the Markdown outline toggle
keeps focus across its two renderings and an entry focuses its heading; One file's Next disabling at the
last file hands focus to Prev; and the safety net lands a removed unmarked control on its region's landing
target while a control the user clicked away from never pulls focus back.
`keyboard-toolbars.spec.ts` covers the Files header's Tab entry and exit, Left/Right wrapping and
Home/End, the Artifacts menu's arrow entry and Escape return, and Escape from a side header to the chat
feed in Chromium and WebKit.

`keyboard-trees.spec.ts` pins the sidebar trees' keyboard model: the Files tree is one Tab stop that
arrows, Home/End, →/← and h/j/k/l walk (another letter does nothing); `S` opens the labelled search field,
which highlights the matches, steps ↓/↑ with wrap, keeps the row on Enter, returns to the start row on Esc
and says "No match"; Enter previews, `Mod+Enter` keeps, Delete confirms and trashes
(focus moving to the next file); after a reload `Mod+Shift+E` lands on the selected row rather than the
first; a workspace row opens its dropdown on Shift+F10 and returns focus on Escape, renames on F2, asks
before removal on Delete, and ← reaches its project; a chat row, in its own flat Chats tree, opens its
menu, ignores F2 and deletes after the confirmation; Specs expand/collapse from the keyboard and Changes
open their menu and kept diff; the Artifacts tree is one Tab stop that ↓ walks, F2 renames, Delete asks
(Escape returns to the row, confirming removes it and focuses its neighbour) and `Mod+Enter` keeps.
`hint-mode.spec.ts` pins the hint-mode extension: `F` types in the chat input while `Mod+;` there and `F`
elsewhere show labels and the bar, and Esc / `Mod+;` leave them; typing a label presses a rail button,
opens a Radix dropdown (whose open menu then scopes the labels) and focuses the chat input without typing;
the first letter narrows the labels, Backspace restores them and Shift on the last letter only focuses a
Files row; an open Settings dialog scopes the labels and survives the Esc that leaves hint mode; while labels show a tab's hover-only × is revealed (opacity 1, a dashed
outline) and labelled, its label closes that tab and focus lands on the neighbouring tab, and the × hides
again; Shift on a Resources row's revealed Stop label (a mocked running command) focuses Stop, which
stays shown, without stopping it; and
Settings → Extensions lists Hint mode without tool chips, switching it off silences both keys and drops
its cheatsheet rows until it is switched back on. A label is found by its position at the target's
top-left; a target must be scrolled into view and its panel's entrance animation finished before the
labels are taken, since they are measured once (and on scroll / resize).
`settings-keyboard.spec.ts` covers row traversal, entering controls and reaching actions, search return,
pending language changes and one wire save for a draft committed by Enter. It runs in Chromium and
WebKit. `keyboard-rebinding.spec.ts` pins Settings → Keyboard's editor against the host: a recorded `Mod+Alt+S`
splits the group (the old chord no longer does) and shows in the palette and the cheatsheet, and Reset
restores `Mod+\`; Replace moves `Mod+K` to Focus chat input, which it then focuses, leaving the palette
unbound until Reset all; a plain key, `Mod+T` and `Mod+,` show the modifier message, the browser warning
and the desktop refusal, Esc and Tab cancel, ↑/↓ walk rows and a locked row ignores Enter; a second page
sees an override after the broadcast and after a reload; Export writes one entry per row, locked ones
included, and Import's summary of a crafted file (one change, a locked and an unknown skip, one unchanged)
applies it; and with hint mode switched off `Mod+;` goes to the palette without a warning, so switching it
back on marks hint mode's `Mod+;` inactive in Settings and the cheatsheet while `Mod+;` opens the palette
and `F` still starts hint mode. Each test resets the overrides (and re-enables hint mode) over the host
wire in `afterEach`.
`keyboard-chat.spec.ts` pins the chat transcript's keyboard model on seeded chats: `Mod+↑` from the
composer onto the newest message and Esc back with the draft and caret intact (a multi-line draft first
takes the caret to its start), ↑/↓ with k/j and Home/End, ↓/j scrolling a message taller than the
feed 40 px at a time with the cursor kept until its end shows and only then stepping on (k scrolls it
back), Shift+Space / Space / PgUp paging the feed by the viewport less a line, Shift+G / Home reaching the
ends (the latest edge following), →/← and l/h expanding an Activity and walking
its nested Thinking and tool steps, a keyboard expand of the newest Activity in a chat shortened by the
bottom Terminal and focus entering an on-screen step of it leaving follow without scrolling the focused
header or step away, C (clipboard), O (a preview tab) and the Shift+F10 item menu, Tab
walking only the focused item's controls then leaving, PgUp/PgDn from the composer paging the transcript
with focus kept, Latest from the keyboard and a history jump landing on the message, focus parked on the
feed when a wheel scroll unmounts the focused row and the next key bringing it back, newest-first order
(and, in a 200-message newest-first chat whose old messages render taller than their estimates, End
reaching the true bottom on the oldest message and Home the top),
the history overlay's Delete (caret at the end only) and entry menu beside its Tab zoom, the Resources
inspector's inert transcript and the @ popup taking Escape first, Stop returning focus to the composer
(a replayed `agent_start` on the intercepted wire keeps the chat streaming without an agent), and h/l on
a tab strip and j/k on a side rail.
`keyboard-escape.spec.ts` pins the Esc that leaves a text field: from the composer with a draft it parks on
the feed with no ring (draft, caret and the region's accent line kept), where `F` shows hint labels, a
second Esc does nothing, ↓ walks to a message and that message's Esc returns to the composer; the @ menu
takes the first Esc; the TODO rail's input lands on its panel root, from which `F` and `Mod+1` still work;
Esc from the Keyboard Settings filter returns to its section and then closes Settings. The terminal's Esc reaches the shell with focus kept. It
also pins the Esc ladder: the TODO input → its panel → the chat feed (no ring, the center's accent line),
and a Files row, the chat's own tab and a top-bar button straight to the feed; with a file in the center,
a Files row, the file's tab and a terminal tab land in its Monaco editor with the tab unchanged, and
Esc in that read-only editor goes back to the file's row; a dialog's button closes the dialog and climbs no further; on Project Home the
Projects tree lands in the main pane.
`keyboard-reading.spec.ts` pins reading files from the keyboard: Enter on a Files row opens the file with
focus in it (the Markdown block cursor), Esc returns to the row (reopening its folder if it was collapsed
meanwhile), a click on a row keeps focus in the tree, and a search-palette file pick lands focus in the file
(a CSV's table); in a Markdown preview j walks the blocks, ↓ scrolls a tall fenced block 40 px at a time
before the cursor moves on (only once its end shows), Space / Shift+Space page and Shift+G / g reach the ends
with the cursor on the last / first block; a CSV scrolls by j (40 px), Space (a page) and l / h sideways,
Shift+G reaches the bottom and Esc returns to its row, and in a 300-row CSV whose last rows are multiline
Shift+G still reaches the true bottom (settled) and g the top; and a read-only code file moves the caret with the view
on j / k (no "Cannot edit" message), pages on Space, reaches its last / first line on Shift+G / g, shows hint
labels on `F` (hint mode's Esc keeps the editor) and returns to the tree on the next Esc, and once a wheel
scrolls away from the caret, j / ↑ step from the first / last visible line instead, so Shift+Mod+M comments on
the text in view — also down one long wrapped line, where the caret's line is on screen but its row is not
(j leaves the caret on the top row, ↑ near the bottom); in a 600-line code file Space / Shift+Space scroll
the view by the viewport less 40 px from where it is, also after a wheel scrolled away from the caret, keep
the caret while it shows and else put it on the first fully visible line (j steps from there), and Space
near the end stops at the end with the caret kept; an HTML file opened with Enter leaves focus on its tab,
never in the frame, so F6 / Shift+F6, the Esc ladder (toolbar, then the row), Mod+1 and Mod+Shift+E all still move it.
`keyboard-review.spec.ts` pins commenting from the keyboard: Tab onto a Pierre diff lands on its cursor
proxy (`review-cursor`: a listbox whose single selected option, its `aria-activedescendant`, names the
line and its place among the stops, while the diff container has no role or tabindex and takes the ring's
outline) and draws the line cursor (j/k and arrows, h/l switching side in split view, Home/End, Shift
extending a range), Enter opens the composer on that range and `Mod+Enter` saves it with focus back on
the line, Tab reaches the card at or below the cursor and `Mod+Enter` / Esc return from it, Delete and
Send keep focus on the card's line and `Shift+Mod+Enter` sends at once (the intercepted
`review.sendComment` never answers, so no chat opens), a virtualized diff scrolls the cursor between far
hunks and Tab back onto the proxy leaves the scroll where it was, Show in file lands in a draft's text
and Tab lands on a sent card, the review tab's `J` stays outside the cursor while `V` passes through, the
cheatsheet highlights the review section and scrolls it into view, a Markdown block range (its proxy
option naming the block and the range) comments on its source lines, an image keyboard frame stores the
drag's normalized region, the swipe divider moves as a slider, and Monaco's `Shift+Mod+M` comments on the
caret line.

## Isolation contract

The no-agent setup seeds one test-owned accepted Go model configuration with no key, and never reads
or copies developer credential/model files. The separately authorized live mode uses only the explicit
protected temporary configuration described above. Runner credential stripping applies before hosts
start. Missing credentials cannot fall back to a different provider. Model UI checks keep unknown
context/pricing/reasoning metadata unavailable instead of inventing an advertised capability.

The cold-start onboarding state is seeded dismissed in the config file and again over the settings
wire, since the host may have loaded config first. The dedicated onboarding scenario restores its
changes. Telemetry, survey, Central and GitHub-star prompting have been removed; no fixture writes
consent, invitation or quota state for those deleted services. Before a fixture reset deletes session
storage, it disposes each owned session ID through the public wire so unfinished execution settles and
closes catalogued terminals before removing their workspace/cwd. The cleanup wire gets its port from
the Playwright project's `baseURL`. An HTTP port probe could reuse a worker's idle connection as the
host closes it. `scripts/e2eResourceCleanup.test.ts`
uses three real owned PTYs to verify release with no agent sessions or remaining workspace files and
checks that rejected cleanup preserves the workspace state.
Cleanup does not parse a transcript just to release it, and cannot turn a malformed renderer fixture
into a failure cascade for otherwise independent tests.

Each scenario's app reset also removes the lane fixture repository's `origin` remote: the topbar's Remote /
Pull request segments read the shared repo config, so an origin a push scenario added must never reshape a
later scenario's topbar. The host's 60-second review lookup cache (per worktree and branch, both of which lane
workspaces reuse) outlives the reset, so a scenario asserting a new workspace's Pull request segment first
revalidates with a window focus. The reset also leaves `gh` signed out (no fake-gh scenario), and a signed-out
lookup is unreliable, so it never clears a review a new workspace record already took from that cache: a
scenario that needs a definite "no PR" writes an empty scenario (`writeGhScenario({ prs: [] })`) before it
revalidates.

The app reset leaves host settings alone (theme, system theme pair, message order, extension switches), and
the lane shares one host. A test that changes one restores it before it ends; otherwise later scenarios, or
the same test under `--repeat-each`, inherit it. Host-owned `recentModels` are the exception: every explicit
model pick appends to them and no wire call restores them, so a model-picker scenario never assumes an empty
shortlist — it reveals the provider groups (`revealModelGroups`) and asserts only the head of the recents.
The chat-history search index ([[submodule-server-history]]) is host memory too and revalidates lazily, so
a scenario's `history.search` can answer with an earlier scenario's or repeat's deleted chats until it has
read the scenario's own. A scenario that acts on a hit therefore searches for a prompt with a per-run tag,
never a fixed text an earlier run's chat could share, unless an earlier search already returned one of its
own chats.

**GitHub review states** (`topbar-review.spec.ts`) need a real-looking PR without a network. Origin is
`git@github.com:<repo>.git` — what both the host's configured-URL read and `git remote get-url` see — with
`core.sshCommand` pointing at the fake-bin `github-ssh` (`ssh.variant simple`), which serves upload-pack /
receive-pack from a local bare repo, so pushes, fetches, and remote-branch deletion run for real. An
`insteadOf` rewrite cannot stand in: `get-url` expands it, and the host's review lookup would then see a
local path and never find a PR. The lane's fake **`gh`** (`fixtures/fakeGh.ts`, launched by a generated
fake-bin shim under the runner's bun, since the host PATH has none) answers `pr list|view` and `repo view`
from a test-written scenario file, applies `pr ready|merge|reopen` to it, and logs every argv so a spec
asserts the exact mutations. Without a scenario it fails like an unauthenticated gh, so every other spec
keeps the gh-less behaviour; `THINKRAIL_GH_OFFLINE` still keeps `pr.open` on the compare hand-off. The reset
deletes the scenario and log and unsets the ssh config. The host caches repository merge settings per origin
URL for the whole run, so a spec that sets its own repository settings names its own repository.

`composer-attachments.spec.ts` sends real browser uploads to the fixture Host. It checks name
collisions, image preservation, cancel and retry, paste/drop draft ownership, and first-turn paths
for Worktree, Default, and projectless Chat. The tests read fixture bytes from the owning workspace.
`new-workspace.spec.ts` commits different template and Skill metadata to two local fixture branches.
It delays old catalog and template-body replies while a new base is selected to test stale-response handling.

**Voice input** (`voice-input.spec.ts`) never reaches NVIDIA's servers or a microphone.
- Every host gets `THINKRAIL_SPEECH_MANIFEST` pointing at a run-specific manifest in the lane's
  `speech-fixture/` directory, which global setup writes (`fixtures/speech.ts`). The runner creates
  `THINKRAIL_E2E_SPEECH_RUN_ID` once and its child processes inherit it, so config, global setup and
  workers agree on the file while each lane keeps its own directory:
  - The runtime archive is a `file://` tar.gz holding a `nemo-speech` shell wrapper that runs the repo's
    `packages/server/src/speech/fakeNemoSpeech.ts` under the runner's bun. Every 160 ms of audio becomes
    the next word of a scripted sentence.
  - The multilingual model is a few-KB `file://` blob.
  - The English model is served over HTTP from the spec itself on the lane's `E2E_SPEECH_PORT`
    (base + 6), a few bytes at a time, so an install can be caught and cancelled.
- Chromium runs with `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`, so the fake
  device's tone streams real PCM frames.
- The host boots before this run's manifest exists (see below) and logs one unreadable-manifest
  warning. Its first speech request then reads the seeded manifest. A run never reuses the previous
  run's manifest name: after an interrupted run, caching that old manifest before global setup
  regenerates the archive would compare the new bytes against the old length and checksum.
- The spec is serial and skipped on Windows, where the wrapper is a POSIX shell script.
- The composer tests exercise the resting mic without focus, split chat panes, read-only inputs, and
  the recording's target. The microphone follows pane resize, and closing a dictated field releases it.
- `voice-field-writers.spec.ts` bundles `apps/web/src/speech/field.ts` through
  `fixtures/speechFieldsEntry.ts` (with `bun build --format=iife`) into a bare page, and drives the
  writers directly in Chromium.
  - It pins contenteditable spacing after a typed trailing space, at a new line and between words.
  - It pins the textarea's input event and Enter hold, and the eligibility exclusions.
- `voice-input-blocked.spec.ts` stubs `getUserMedia` with a `NotAllowedError` in an init script. It
  pins the blocked state (enabled, tooltip naming where to allow access) and a retry once access
  returns. Headless Chromium without the fake-UI flag does not deny reliably.
- **Opt-in real engine.** `voice-input.real.spec.ts` runs only with `THINKRAIL_E2E_REAL_SPEECH=1`, which
  also keeps the fixture manifest off the host: `THINKRAIL_E2E_REAL_SPEECH=1 bun run e2e
  e2e/voice-input.real.spec.ts`.
  - It downloads NVIDIA's pinned runtime and the 742 MB model, checked against their SHA-256.
  - Chromium loops `fixtures/speech-audio/dictation.wav` (a 5 s, 16 kHz synthesized sentence) as the
    microphone, and the test asserts that the real transcript reaches the draft.
  - It is never part of `e2e` or `e2e:full`: a run spends a 750 MB download and about 5 minutes.
    `e2e:full`'s no-agent phase clears the variable. With it set, the fake-engine `voice-input.spec.ts`
    skips itself, because its host would have no fixture manifest.

Playwright starts the host (`webServer`) before `globalSetup`, so global setup clears the lane's data dir
while a live host writes its logs there; it removes the dir with `removeTree`, which retries the resulting
`ENOTEMPTY` instead of failing the lane.

Every concurrent lane derives a distinct data dir, HOME, fixture repository, binary cache,
desktop cache/state plus ready/control files, Playwright transform cache, restart artifacts,
picker/editor control files and host/restart/binary/desktop ports. The
transform cache is lane-local because Playwright's shared cache assumes a single runner process; sharing it
lets a cold shard consume another shard's partially written transform. Every host (source, binary, desktop,
and the restart spec's own) receives `SHELL` pointing at the lane's fixture `login-shell` next to the
editor stubs. When a launcher explicitly opts into `resolveShellEnv()`, its login-shell probe merges PATH, so the
fixture answers the probe (recognized by shared's `LOGIN_ENV_MARKER`) with that marker and the same hermetic
PATH the host was given, and otherwise execs the runner's real shell, keeping terminal specs on a genuine
shell. Without it the probe would merge developer-machine directories into the hermetic PATH (and import the
developer's login environment) and a spec could reach a real `central`, `pi`, or editor. (The `.bun/bin` directory name is historical: it once marked the PATH as complete to a short-circuit
that no longer exists.) Folder selection comes from one picker control file across the source,
binary, and desktop hosts: plain content returns a path and an `error:<message>` directive forces a
platform-independent failure. The source host also receives empty `DISPLAY` and `WAYLAND_DISPLAY`, so a
broken control cannot reach a developer's Linux display; native Linux preflight stays unit-covered. Port
allocation remains stable and collision-safe across
worktrees: the registry claim distinguishes
a lane's logical key while checking staleness against the real worktree path. Legacy plain-path claims are
still valid.

Cross-window placement probes wait for the peer's initial chat hydration before changing its layout;
creating a terminal can legitimately supersede an in-flight passive restore, which is not placement leakage.

A tab-drag probe that commits a drop releases only once its destination reports `data-drop-active="true"`:
dnd-kit drops on the `over` target its renders committed after the last processed move, not at the release
point, so a release that outruns the final move's render lands on the previous position's target — often
none, a silent no-op.

Different worktrees may run concurrently. Two complete E2E invocations in one worktree remain sequential;
the lane ids are deliberately stable across runs so interrupted state is reclaimed rather than leaked.
No path may fall back to `~/.raildesign`, the developer's HOME/config trees or a real pi agent directory.
The live runner reads only its explicitly authorized protected temporary SDK configuration, never a
global Central artifact or a developer model/credential catalog.
A sandboxed home is handed to every host as **both `HOME` and `USERPROFILE`**: `homedir()` — pi's own home
resolution — reads `USERPROFILE` on Windows and ignores `HOME`, so `HOME` alone would silently leak a
Windows lane into the real profile (see `module-shared`). Every spawner — the Playwright web server, the
artifact and live-restart hosts, the workflow harness, and the artifact probes — takes that home through
`@thinkrail/shared/toolHomes`' `toolHomeEnv`, so each agent tool's config home (what account detection reads)
lands in the sandbox and a new detection source is pinned everywhere at once.

## Boundary

- **Owns:** browser scenarios and fixtures under `e2e/`, their Playwright configuration/runner entrypoints,
  isolation and port-allocation rules, report orchestration, and the public `e2e*` package commands.
  `e2e/fixtures/git.ts` is the one place specs shell out to `git` (`git`, `gitQuiet`, `gitText`, `gitAs`,
  `gitBare`, `commitFile`); `gitAs`/`commitFile` pin a throwaway e2e identity so a seeded commit's authorship never
  depends on the developer machine's real git config. Known bare fixtures use `gitBare`, which selects
  their explicit `--git-dir` without weakening `safe.bareRepository` or guessing repository type.
  `e2e/fixtures/pierre.ts` is the one place specs
  touch `@pierre/diffs`' DOM and worker (`pierreLines`, `pierreLineNumber`, `selectPierreLine`,
  `pierreCollapsedContext`, `pierreDeletionsSide`, `holdPierreWorkers`): a Pierre release that renames
  `data-line`, `data-column-number`, `data-unmodified-lines` or `data-deletions` is a one-file repair, and no spec
  encodes how a line is selected. A probe that reveals a line inside a Pierre surface holds the worker script
  (`holdPierreWorkers`) until the reveal is requested: a loaded runner lays the rows out only after the
  reveal, so the line must still come into view then. `e2e/phone-review.spec.ts` is the phone-class gate for the review
  surface — Pierre file rendering, unified-only diffs, tap-to-comment and inline placement at
  `PHONE_VIEWPORT` — reached the way the desktop shell reaches a phone today: open at desktop width, then
  resize and hide the auxiliary stacks.
  `e2e/no-webassembly.spec.ts` launches Chromium with `--js-flags=--jitless`, which removes
  `WebAssembly` from the page and its workers alike, and pins that a diff, a phone-class code file, Monaco
  and a chat fence still show their source as plain text.
- **Consumes:** the built web artifact, the host's public boot/wire behavior, sanctioned server test-fixture
  exports, CLI binary, the locator, ready-document poller and `within` deadline from [[module-artifact-tests]], shared
  retrying teardown helper, git, Chromium, and Playwright. Standalone native/installer smoke and shared
  artifact probes are owned by that test workspace, outside Playwright discovery.
- **Forbidden:** fake application backends, provider fakes in production boot paths, browser imports into
  product modules, default/no-agent tests depending on developer state, agent tests reading anything beyond
  the explicitly authorized protected SDK configuration, or parallel workers sharing one mutable host.

## Verification policy

`e2e/tsconfig.json` type-checks every `e2e/` TypeScript file as part of root `typecheck:root`. Its
`exclude` list is a shrinking to-do of files with known type errors; fix a file and drop it from the list
rather than adding new entries.

During iteration, run the affected specs and use Playwright's last-failed mode. Flake repairs replace
irrelevant expensive setup with equivalent fixture state and wait for observable readiness; blanket retries,
arbitrary sleeps, and assertion weakening are not synchronization policy. A race guard forces the hazardous
interleaving (held animation frames, a held reply) rather than sampling it in a CPU-throttled loop, whose cost
scales with runner speed and outgrows the test budget on CI. An assertion that something happens without a
settle wait freezes the page clock (`page.clock.pauseAt`) before the gesture, so a regressed timer can never
fire, instead of racing a wall-clock `timeout`; `page.clock.runFor` then plays a settle window out
deterministically. Managed-tree signal coverage judges graceful cleanup only after the runner exits — exit
follows the force phase, so a cleanup marker present then was written before the SIGKILL — and its fixtures
publish markers by atomic rename. The grace runs from forwarding, after the descendant `ps` snapshot; a window
timed from the test's own signal would charge the snapshot's latency to the grace. Live-provider completion waits on
the session's streaming state after response evidence appears; the optional rendered `Done` row is not a
terminal-state contract. Scenarios whose subject is a client-side send transformation assert the exact
outgoing `session.prompt` frame rather than treating a
mounted optimistic transcript row as delivery evidence: a fast provider rejection can add a taller error,
scroll to the latest row, and legitimately virtualize the preceding user row. Chat-order coverage seeds
multi-round transcripts and asserts both latest edges, their physical **Latest** destinations, host-qualified
browser-local persistence, and cross-browser isolation without involving a provider. Hydrated-history
coverage seeds one canonical giant Markdown block and drives real coarse wheel input so initial virtual
geometry cannot clamp before the row mounts. Chat-title coverage uses persisted Pi transcripts to prove the
native `/name` path, open-tab and closed-history inline rename paths, keyboard focus recovery, bounded
long-history scrolling, and reload durability without involving a provider. First-prompt label coverage
(`chat-title-fallback.spec.ts`) seeds unnamed transcripts to pin the host-projected label on the tab strip,
Recently closed and the search palette's chat rows (`data-title-source="prompt"`, full line as tooltip,
word-boundary cut, found by words past the cut), an inline rename that starts from the empty real title and replaces the label, and the instant label
from the optimistic first send; it cannot persist a sent prompt without a provider, so the live path's
durability is the server unit test's. Palette name coverage (`search-palette.spec.ts`) seeds a named chat in
a workspace the page never opened, finds it by a word only its title holds, renames it from a second wire
client while the palette stays open, and pins that the page sent no `session.list` for either. Its preview-cap scenario grows `notes.txt` only once
the palette's host search has settled (no group indexing or refreshing): a re-ask stats the grown file and
switches the pane to too large without reading it, so the refused refresh would never be asked. Find in Files coverage (`find-in-files.spec.ts`) writes its probe
files into the fixture repository as an untracked folder removed after every test — a binary with NUL
bytes so `git grep -I` skips it, and a file past the host's line limit — and pins the chord, grouping
and counts, the Monaco preview and the open-at-line selection overlay, the restored window, smart-case
and the `Aa` / `W` toggles, the limit banner, the Project Home scope entering the Default workspace, the
palette command, double Shift staying inert over the window, the window staying inside a short and a
narrow window (`expectDialogContained`), and the older-host notice with no `search.text` frame on the
wire. Open-in-browser coverage (`open-in-browser.spec.ts`) writes a page and its sibling stylesheet into the
fixture repository and pins the visualize card's action opening a new page at `/view/<workspace>/<path>` whose
sibling sheet applies, whose inline script runs and whose `fetch` to the host is blocked, the Files tree menu
offering it for an HTML file and not for Markdown, and the file tab's toolbar carrying it — for an `.xhtml`
file too, whose single renderer would otherwise hide the toolbar. Visualize coverage
(`visualize.spec.ts`) independently seeds short historical tool-call/result transcripts through the
sanctioned session fixture before workspace entry. It pins completed/default-expanded diagrams,
fullscreen SVG growth, pan/reset/Escape and claimed WebKit pinch gestures, exact comparison pros/cons
and recommendation, and assistant mermaid fences alongside tool diagrams re-rendering to the host's
`--container-elevated-bg` after selecting a discovered opposite appearance in real settings. Malformed
source is seeded as a successful historical tool result (`isError: false`) so both tool and chat exercise
the renderer's plain-source fallback, not the tool-error branch. File previews write mockups into the shared
fixture repository (removed in `finally`) and pin the HTML renderer in the card, the before/after 2-up diff,
a region comment's Send carrying the card's chat `sessionId` over the wire, HTML design-width scaling and the
width switch, full screen, Open in tab, and a before/after opened as a comparison diff tab (mockups
interactive with scripts only, Preview switching to static frames with same-origin access only, swipe
available) that survives a reload. A huge comparison opts in through Show diff anyway while an unrelated file changes every 400 ms (each
write its own watcher frame, past the 300 ms quiet flush), so updates keep landing inside the expensive first
mount. These regressions need no provider,
prompt submission, route mock, or screenshot. Extension on/off coverage (`extensions-settings.spec.ts`) drives the
real Settings → Extensions switch of every shipped extension (`visualize`, `ask-user-question`,
`web-access`, and the web-only `hint-mode` row the host catalog lacks) through `settings.update`, proves it
survives a reload, and seeds a historical `visualize` call that must still render
its diagram and an answered `ask_user_question` call that must still render its record while the extension is
off. Opening and reloading this page must not show the retired Pi package installer or built-in package
controls, or send any `packages.*` request. Each test restores every switch in `afterEach` because the
shard shares one host. `environment-settings.spec.ts` drives Settings → Environment through rejected
and accepted saves and a reload. It verifies that the retired agent-directory control is absent and
that an accepted ordinary environment variable persists with a restart notice. It clears the stored
record in `afterEach` so no later restart-based spec boots with it. The provider-backed counterpart in
`visualize.live.spec.ts` runs first: with the extension off the agent is never offered `visualize`, and the
existing diagram/comparison tests that follow re-prove the restored tool in the same chat; a last test
asks for a before/after UI proposal without naming the tool and expects mockup files under
`.thinkrail/context/mockups/` shown as a rendered diff, which pins the tool's prompt guideline. MCP tool-card coverage
(`mcp-tool-cards.spec.ts`) seeds historical `mcp__*`, resource and `tool_search` results the same way and pins
the single shared image strip, the collapsed JSON tree, Full output through the real `mcp.readOutput`
(a recorded file and an expired one), Sign in deep links into Settings › MCP servers or Providers according
to the host's reported authentication kind (provider identity remains visible), and the raw-text fallback for a truncated listing; its element shots under `e2e/screenshots/mcp-tool-cards/` are review evidence
only. Questionnaire coverage uses canonical persisted tool-call/ack fixtures to pin six-question rounds
beyond four, the docked sheet (stub in the
transcript, pinned controls around a scrolling body under the 70% cap, restored page, collapse kept across
a chat switch, stub expand-and-focus, the sheet above the composer under an open Resources inspector, the
receipt left in the transcript after answering, the cap following *Question panel height*), coarse-pointer
focus, tabs/question/footer at one y across paging and choosing, notes and Other growing in
place under a height that never shrinks, Discuss marking/cancelling/sending (asserted in the session file),
the receipt's fold, per-question Options and remembered manual fold, and the keyboard model (arrows only
move, Enter picks, Space opens a note, `d` discusses, fields park on their own row, the platform chord
submits or nudges), and an open note closing on a background press or on focus leaving the card without
stealing the press aimed at a row or Add note below it (`ask-user-question.spec.ts`). `ask-previews.spec.ts` writes mockups
into the fixture repository (removed in `finally`) and pins the question preview and the option pane (HTML,
before/after, mermaid, none) at one card height, full-screen keys that never page or skip, a file removed
under its preview, and the picked file's path in the persisted answer. It also checks full-screen comparison,
synchronized HTML scrolling, focus during view changes, returning focus to the chosen option after
selecting a preview, and read-only comparison from the receipt. `ask-keyboard.spec.ts` exercises
question arrival, rebinding, editor focus, keyboard submission and Skip. Its receipt checks and the
comparison receipt test verify the browser's current session, run, call, interaction and revision request
before replaying the corresponding SDK result event. The Host handler tests separately exercise live
scripted SDK admission and one-time application. `plan-ask.spec.ts` adds the same file preview on the
plan page. These four specs also run in a **`webkit` Playwright project**: the macOS desktop
is the system WKWebView, whose Tab skips buttons without an explicit `tabindex` (the regression this lane
exists for). CI installs WebKit with the system libraries it links, not its media plugins (`.github/SPEC.md`);
Linux WebKit may not reproduce the macOS Tab rule,
so the card's markup guard (every control an explicit tab stop) is the platform-independent net. All of this
runs without provider variability; desktop package tests separately pin the stable
backend-profile/window adapter required across dynamic-port restarts. Streaming-band coverage remains
`@agent` because only actual provider row growth exercises that lifecycle. Stream-mount coverage injects
synthetic `session.event` frames into the page wire (`fixtures/streamReplay.ts`) under CPU throttling to prove
a working chat stays shown when it mounts; it is not evidence of provider behavior. Stream-pin coverage
replays a long markdown answer the same way and samples geometry in a `ResizeObserver` registered after the
app's, so it reads what paints: once the edge reaches the pin line at the viewport bottom, every sample keeps it within 2 px and
`scrollTop` never moves back by more than 1 px (a sub-pixel content shrink can clamp it by one).
Its upward-reading case wheels toward history through a long transcript while the answer streams and
samples one `MessageChannel` turn after each frame, i.e. after paint. No sample may move visible
content toward the latest edge, and the content must move by the reader's notches. This is the guard
for the Virtuoso compensation patch ([[submodule-web-chat]]). A second case dispatches an untrusted wheel
while pinned. In Chromium it scrolls nothing, standing in for a notch that WebKit's async scrolling lost
to a pin write. A real notch 400 ms later must then move the content by exactly its delta and detach,
without the pin catching up first. WebKit performs a default scroll for an untrusted wheel, so this case
cannot model the loss there.
A streaming chat with a tall visualize mockup exercises wheel input inside static and interactive
frames. Input at the frame boundary scrolls the transcript and detaches the reader. A script that
focuses an input during streaming leaves the reader following.
Before handoff, every app-affecting change runs the complete `bun run e2e` no-agent gate. Artifact-only
regressions remain separate `e2e:binary`, `e2e:desktop` and native artifact gates; passing source UI
checks does not establish packaging or installer acceptance. The Stage 1 SDK live gate uses the exact
accepted Go model and real tool execution, approval and Stop; it cannot substitute another model or a
fake agent.

The first scenario in `raildesign-stage3.live.spec.ts` exercises Skill body and AGENTS instructions,
Plan mutation and approved Spec creation, then checks stored state and the Plan UI after refresh.
It is a focused live-provider check; adding the scenario does not claim it ran in an offline batch.

The connected Stage 3 scenario uses that same parent session for Skill-directed Plan/Spec effects,
real stdio MCP resource reads, a completed foreground child and a last-started background command.
It verifies stored identities, the rendered MCP/child/Plan/command results after reload, then stops the
idle parent's still-owned command and retains its output. Its approval replies match the native call
identity, exact tool and owned Spec path/command; its fixture config is removed even on failure.
Before Stop the badge counts the command and connected fixture MCP server. Stop pauses that session's
owned MCP connections without disabling their configuration, so the badge changes from two to zero;
direct resource snapshots prove the command is stopped, the only child is completed and no session MCP
connection remains. The stopped snapshot is captured before its UI assertions.
Its finally-time proof captures the phase, latest parent snapshot and actual MCP read trace before
abort/config cleanup, including diagnostic read errors when the host is unavailable.
This scenario does not claim cancellation of the already-completed child; active-child cancellation
remains with the separate SDK lifecycle tests.
Both Skill probes check parent instruction markers in the last actual text-bearing assistant answer.
The connected child proof verifies text separately from transcript output usage, so thinking-only
rows never satisfy answer assertions.

The SDK E2E model fixture leaves `maxTokens` unset (`null`) to use the product's bounded default output budget.

The Stage 3 background live scenario checks command output through refresh and parent Stop.
Subagent live checks cover separate transcripts and owned cancellation. Unit process regressions cover
commands retained by completed children and all three Stop controls.

The child-owned command browser fixture seeds real child/session archive records and checks the parent's
command row and log through reload, including the absence of Stop authority for settled history.
Actual parent, child and stop-all process termination is covered by SDK tests with live OS processes.

Artifacts coverage uses ordinary workspace files and public list/restore/file APIs. The no-agent suite covers kept restore, user deletion/rename/cut, arrival markers and local preferences, Mention preserving draft/selection, and keyboard landing/recovery. artifacts.live.spec uses a fresh SDK UI chat with two explicit turns, exact approvals and new completion IDs: real apply_patch v1→v2, two saved visualizations, ignored output and explicit latest-byte Restore. No private Pi history or kept-store fixture supplies execution evidence; browser reload is not host restart acceptance.

The focused SDK publication case checks the recorded chat and round, a clickable publication card,
and an Outputs list containing the published file. A user-specified destination elsewhere in the
worktree is opened from its chat link and verified at the requested path. The Context listing is
checked for duplicate copies. Files, Specs, and Artifacts browser tests capture the `fs.reveal` request
and its workspace identity without starting an OS file manager.

HTML mockup browser cases verify interactive previews and diff frames, local paths, sandbox network denial, and static desktop fallback through native-bridge detection.

`panel-sections.spec.ts` exercises Chats and Projects section disclosure, keyboard access, persistence, activity counts and navigation on Chromium and WebKit.
