---
id: module-ci-release
type: module-design
status: active
title: Browser CI and CLI artifact build
parent: architecture
depends-on: [module-cli, module-shared, module-repo-scripts, module-artifact-tests]
---

## Responsibility

Validate pull requests to `DesignRail` and build the standalone CLI that serves the browser workbench.
The fork tracks upstream ThinkRail on `main`. Its website deployment workflows are disabled.

## CI

CI checks dependencies, boundaries, spec surfaces, i18n, the React compiler baseline, lint,
types and unit tests. App changes also run the no-agent browser suite in three shards and the
Windows host and CLI smoke tests. Changes that affect packaging also run the CLI binary browser
suite in four shards. Merge groups run the binary suite for any app change.

The change classifier compares the checkout with its base and counts both sides of a rename.
When the diff is unavailable, all jobs run. `CI passed` accepts skipped jobs only as allowed by
the classifier. WebKit's apt cache is seeded on pushes to `DesignRail` and shared by its PR jobs.
The workflow reads the Bun version from the root manifest.

## CLI artifact build

`.github/actions/build-binary` stamps the version, channel and source commit, builds the browser UI,
compiles the host for the runner's Bun target and smoke-tests the resulting executable. The
`artifact-name` and `artifact-path` outputs identify the CLI file. The composite action does not publish.

## CLI installation

Root `install.sh` and `install.ps1` remain CLI-only consumers: validate channel/version identity, resolve the
requested release, validate its tag against the selected channel's exact grammar before constructing any
artifact URL, download the native CLI plus `SHA256SUMS`, verify it, and stage replacement in the
destination directory before an atomic rename. Prefix checks are representation-based rather than ASCII-only:
Unicode and benign `@`/`+` components remain valid, while each platform rejects characters that would corrupt
metadata or startup-shell syntax. Git Bash writes native-readable Windows metadata; malformed shell PATH blocks
are preserved rather than rewritten. On macOS, `install.sh` selects arm64 when the shell runs under Rosetta
(`sysctl.proc_translated` is 1) even though `uname -m` reports `x86_64`, so Apple Silicon always gets the
native CLI and a translated x64 install moves to arm64 on its next self-update. CLI self-update binds
metadata to the running executable and invokes these installers rather than duplicating download/checksum
logic. Controlled script tests own these regressions; finalized Windows PowerShell/Git-Bash and custom-volume behavior remains release qualification.
The `install.ps1` suite starts PowerShell once in a warm-up hook with its own budget before its timed tests:
the first `powershell.exe` launch on a fresh hosted runner has taken up to 31 s (2–14 s in passing runs),
a one-time environment cost that no single test's budget should absorb.
