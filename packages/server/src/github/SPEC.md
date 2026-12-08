---
id: submodule-server-github
type: submodule-design
status: active
title: github — local gh auth status
parent: module-server
depends-on: [module-contracts]
tags: [public-surface-checked]
---

## Responsibility

Read-only local GitHub CLI (`gh`) auth status for the New-Workspace dialog's "Connected" pill + Refresh
(and the Settings "Local GitHub" block). Shell-out only, server-side, on the host's resolved login PATH.

## Boundary

- **Owns:** `githubAuthStatus()` and `githubRefresh()` probe the active github.com account via
  `gh auth status --hostname github.com --active --json hosts`. The bounded subprocess has eight
  seconds and returns machine-readable output with forced colors disabled. Login and scopes come
  from the active account. A missing CLI, no github.com account, or a confirmed rejected credential
  gives `connected: false`. Network errors, a timeout, unsupported options and malformed output
  add `unverified: true` so Settings can retain its last confirmed answer.
- `ghSetupProblem()` runs the same probe after a direct PR action fails. Failure to launch gh returns
  `missing`. A confirmed sign-out returns `unauthenticated`. Every other result returns `null`
  and preserves the compare-page hand-off. `THINKRAIL_GH_OFFLINE=1` skips the subprocess for local tests.
- **Public surface (barrel):** `githubAuthStatus`, `githubRefresh`, `ghSetupProblem`.
- **Allowed deps:** `contracts` (`GithubAuthStatus`); `subprocess` (`runBounded`, the bounded child both
  probes spawn under). No `git`/`projects` reach — it's a pure `gh` probe.
- **Forbidden:** `host`; sibling features; being bundled into the browser (`gh` is shelled, never bundled).

## Get right

- **`missing` means the probe could not launch `gh`; there is no `Bun.which("gh")` pre-check.** A bare
  `Bun.which` reads the PATH from process start (the trap in `editors/SPEC.md`), and a Dock or Finder
  launch gets the login PATH only later, from `resolveShellEnv()`. So the pre-check said `missing` for a
  `gh` that the callers could run (#1283). The probe resolves `gh` on the same live PATH as they do.
