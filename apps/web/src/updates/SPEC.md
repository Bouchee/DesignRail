---
id: submodule-web-updates
type: submodule-design
status: active
title: updates — optional application update capability
parent: module-web
depends-on: [module-contracts]
tags: [ui, updates]
---

## Responsibility

Present the host-owned CLI update status in Settings and in the workbench header.
The host chooses and runs the update command. The browser sends an empty version-gated request.

## Boundary

- **Public surface:** `useUpdates`, `UpdateSettings` and `UpdateReadyButton`.
- **State:** the versioned wire carries the optional host snapshot. The store retains it through a
  disconnect until the next welcome replaces or clears it. With no snapshot, the update UI is hidden.
- **Actions:** Run Update for an available release and Retry on failure. Older host notices give
  fixed `DesignRail update` guidance. Success asks for a manual host restart.
- **Dependencies:** contracts, store, browser UI primitives, and locales. Command text, release
  choices, and arbitrary host diagnostics stay on the host.
