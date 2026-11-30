---
id: submodule-web-shell-chat-reconciliation
type: submodule-design
status: active
title: shell/chatReconciliation — local chat placement and host cache convergence
parent: submodule-web-shell
tags: [chat, layout, reconciliation]
---

## Responsibility

Converge host-owned chat/session existence and transcripts with this frontend surface's workspace-local placements, render cache, and history—without turning cache state into placement authority.

## Boundary

- **Owns:** generation-qualified hydration for locally placed chats; authoritative session-list reconciliation with bounded passive auto-open; exact-chat route-target validation and first-priority local placement/focus; failed catalog/transcript reporting and retryable history fallback; missing/tombstoned session pruning; chat-location/deep-link orchestration; expiry of a palette composer focus request once its destination settles elsewhere (`useComposerFocusExpiry` clears what `selectComposerFocusRequestStale` reports); and stale-read/local-placement rechecks before installation.
- **Public surface (`index.ts`):** mounted tombstone, catalog/cache, chat-location, and composer-focus-expiry reconciliation hooks plus locally placed-chat hydration/current-destination operations required by intent handling and retry UI.
- **External deps:** contracts chat/session types; chat transcript hydration; store session/cache/navigation APIs; transport session reads; shell-neutral `lib`; React.
- **Forbidden:** host session lifetime, terminal reconciliation, frame geometry/topology, generic placement policy, feature-panel rendering, server/shared/pi imports, current-layout transport, or selecting a tab merely because domain hydration arrived.

Every asynchronous path verifies connection generation, workspace/session tombstones, current request identity, and surviving semantic local placement before installing state. An exact-chat route target owns its session hydration while unresolved, preventing duplicate reads. Only successful authoritative absence consumes an unresolved target; catalog/transcript failure retains it for reconnect. Once its local placement, workspace attention, and runtime converge, the target clears and URL sync resumes.

Locally persisted chat references hydrate on workspace activation. After the first valid catalog, an
entry pass can passively open up to `AUTO_OPEN_CHAT_LIMIT` (4) of the newest live sessions or sessions with
open todos. It can use the newest session as a fallback when none qualify and the page has placed none
of the workspace's existing chats. A placed chat closed before the read completes stays in history.
Closing the only restored chat can leave the workspace empty.

The attempt belongs to the workspace for the lifetime of the page. It is spent when the first
passive open is enqueued or when a pass with an authoritative list settles on its connection,
including a transcript failure. A reconnect can retry an interrupted pass that has opened nothing.
A reload is a new page. Every pass still refreshes history and prunes missing local placements,
including after a host restart. A pass handling an exact-chat route skips passive opens and spends the
entry attempt. Explicit routes and history actions can reopen closed chats.

The entry remembers placed chat IDs and the initial center navigation stamp across reconnects.
Before applying a delayed transcript read, it rechecks the current placement. A chat placed and closed
while the read was pending stays closed. If the workspace ceased to be an empty arrival during a
fallback read, that result goes to history. A newer selection or a close that leaves another chat
placed retains focus. Cached runtimes can open without another transcript request. A failed candidate
transcript remains available for retry in history. Catalog and transcript failures report only for
current connected passes. Chat-location transitions use their own request navigation stamps.
