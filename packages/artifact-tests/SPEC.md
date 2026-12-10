---
id: module-artifact-tests
type: module-design
status: active
title: CLI artifact test harness
parent: architecture
depends-on: [module-cli, module-server, module-shared]
references: [module-browser-e2e, module-ci-release, module-ext-visualize, module-ext-ask-user-question]
tags: [testing, artifacts, public-surface-checked]
---

## Responsibility

Smoke-test the compiled CLI and verify the release and installation scripts in disposable fixtures.
The smoke boots the actual binary with isolated home, data and cache directories. It checks host health,
browser assets, wire RPC, file reads and worktrees, PTY I/O, and record retention after restart. The
Windows smoke also reads the compiled executable's resources to verify the icon and file properties.

## Boundary

- **Public surface:** `binaryArtifactPath`, `reapProcess`, `within`.
- **Allowed dependencies:** the CLI's artifact name, contracts, server history fixtures, and shared release
  identity and teardown helpers. The harness reads executable resources through `resedit`.
- **Isolation:** no application internals, model credentials or real-user state. Browser E2E owns browser
  orchestration and may import the binary locator, process cleanup and deadline helpers.
- **Install verification:** preserve checksum, path validation, atomic replacement, existing-binary
  retention and malformed-profile checks for `install.sh` and `install.ps1`.
