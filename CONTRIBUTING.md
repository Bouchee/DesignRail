# Contributing to DesignRail

Thanks for your interest in DesignRail! Contributions of all kinds are welcome — bug
reports, fixes, features, docs, and feedback.

By contributing, you agree that your contributions will be licensed under the
[Apache License 2.0](LICENSE), and you agree to abide by our
[Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting bugs and requesting features

Open a GitHub issue. Before filing, search existing issues to avoid duplicates. For
bug reports, include:

- What you did, what you expected, and what actually happened
- Your OS, Bun, and Node versions
- Relevant logs or a minimal reproduction

## Development setup

Install [Bun](https://bun.sh) 1.4.5. The Astro 7.4 website build and typecheck require Node.js ≥ 22.23.4.
For model calls, configure a Responses-compatible model in **Custom endpoints** or set
`OPENAI_BASE_URL`, `OPENAI_MODEL` and `OPENAI_API_KEY` on the host. Use the base URL before
`/responses` and keep the API key in the host environment.

```bash
git clone https://github.com/Bouchee/DesignRail.git
cd DesignRail
bun install
bun run dev
```

`bun run dev` boots the host and the web client together and cleans up on `Ctrl+C`. Source/dev runs and
locally unstamped builds expose no application updater: update a checkout with Git and rebuild it.
Running `DesignRail update` from source installs a published binary; it does not pull, install
dependencies, or rebuild the checkout. On-disk app state (projects, workspaces, worktrees) lives under
`~/.designrail` by default. Set `THINKRAIL_DATA_DIR` to use a separate state directory for a checkout.

To serve the built web client directly from a checkout:

```bash
bun run build:web
bun run apps/cli/src/index.ts --no-open --host 127.0.0.1 --port 24242
```

Open the printed URL. Pass a Git project directory as the final argument to open it at startup.
To compile a standalone host, run `bun run build:binary` and verify it with `bun run smoke:binary`.

## Repository layout

[`architecture.md`](architecture.md) lists every app and package with its role and allowed dependencies;
each module carries its own `SPEC.md`.

## Testing and linting

Run the fast gates before opening a PR (they also run as the husky pre-commit hook):

```bash
bun run lint        # biome
bun run typecheck   # tsc across all packages
bun run test        # unit tests (root tooling + each package)
```

`typecheck` runs TypeScript 7's native `tsc`. TypeScript 7 ships no `tsserver`, so an editor set to "use the
workspace TypeScript version" falls back to its bundled one; for the same checker as CI, use a TypeScript 7
language-server integration (for VS Code, the TypeScript Native Preview extension).

Every change that touches the app is verified by the end-to-end suite against the
real UI. The no-agent gate builds once and automatically uses isolated parallel
shards (half the available CPUs, capped at eight):

```bash
bunx playwright install chromium                    # one-time
bun run e2e                                         # complete no-agent gate
bun run e2e -- e2e/changes.spec.ts                  # focused iteration
bun run e2e -- --last-failed                        # repair loop
bun run e2e:serial                                  # one-host debugging fallback
bun run e2e -- --shards=12                          # explicit 1–16 override
bun run e2e:binary                                  # packaged CLI host (build first)
bun run e2e:full                                    # includes live provider tests
bun run e2e:agent                                   # only @agent; remains serial
```

Use focused or last-failed runs while iterating, then run the complete `bun run e2e`
once before handoff. On macOS, every public browser E2E command prevents idle system sleep for the
runner's lifetime while allowing the display to sleep normally. Agent-driven specs are tagged `@agent` and use an isolated home and DesignRail data directory.
Set `DESIGNRAIL_E2E_CONFIG` to the protected live acceptance configuration before running them.

## Module boundaries

ThinkRail is built as a set of clearly bounded, fractal modules: each package is a
module, and directories inside a package are modules too. A sub-module exposes its
public surface through an `index.ts` barrel; siblings import through that barrel,
never its internals. Every module has a `SPEC.md` that states what it owns, what it
exposes, and what it must not reach into. Keep changes within these boundaries, and
cover a module's public surface with tests where practical.

## Specification-driven development

ThinkRail is developed spec-first: hierarchical, interconnected specs live in the
repo alongside the code — top-level specs at the root
([`goal-and-requirements.md`](goal-and-requirements.md),
[`architecture.md`](architecture.md)) and a co-located `SPEC.md` for every module.
**The spec leads the code:** a change that moves or blurs a boundary, contract, or
decision updates the relevant `SPEC.md` first, then the code and the tests that pin
it. See [`AGENTS.md`](AGENTS.md) for the spec workflow.

## Translations

ThinkRail's interface strings live in one file,
[`packages/locales/en.json`](packages/locales/en.json): a flat JSON object of named keys
(`"settings.language.title": "Language"`). A translation is the same file with the values translated.

1. Copy `en.json` into `~/.thinkrail/locales/` as your language's code — `de.json`, `pt-BR.json`,
   `zh-Hant.json`. Keep the keys; translate the values. Strings you leave out stay in English.
2. Keep every `{{placeholder}}` exactly as written (a string whose placeholders differ from English is
   ignored) and keep `<0>…</0>` markers around the same words. Keep literals the user must type
   verbatim too — a protocol answer such as OpenSSH's `yes`, a JSON key, a flag, or a command — even
   when the prose around them is translated.
3. Counters come in plural forms: English has `key_one` and `key_other`; write the forms your language
   uses from `_zero`, `_one`, `_two`, `_few`, `_many`, `_other`
   ([CLDR plural rules](https://www.unicode.org/cldr/charts/latest/supplemental/language_plural_rules.html)).
   Russian, for example, uses `_one` (1, 21, 31…), `_few` (2–4, 22–24…), `_many` (5–20…) and `_other`:
   `"tools.read.firstLines_one": "первая {{count}} строка"`,
   `"tools.read.firstLines_few": "первые {{count}} строки"`,
   `"tools.read.firstLines_many": "первые {{count}} строк"`. Each form may show `{{count}}` or leave it
   out; a form you skip falls back to your `_other`, so a counter never switches to English.
4. Open **Settings → Language** and pick your language. ThinkRail reloads the file every time you save,
   and the page shows a problem with the file if it can't be read.

To ship a translation built-in for everyone, open a pull request that adds it as
`packages/locales/<code>.json`, adds a `TRANSLATIONS` entry
`"<code>": new URL("../<code>.json", import.meta.url)` in `packages/locales/src/index.ts`, and adds the
language to the built-in list in `README.md` — nothing else needs to change. It may be partial;
`bun run test` checks it against `en.json` (keys, placeholders, markup, plural forms). Agent replies,
tool output, skills, and prompts are not part of the interface and are not translated.

## Submitting changes

1. [Fork the repository](https://docs.github.com/articles/fork-a-repo) and create a
   branch off `main`.
2. Make your change, keeping it focused. Match the surrounding code style and the
   conventions in `AGENTS.md`.
3. Add or update tests and specs, and run the checks above.
4. Open a [pull request](https://docs.github.com/articles/creating-a-pull-request)
   against `main` with a clear description of *what* changed and *why*.

Write commit messages and PR descriptions that explain the reasoning behind the
change, not just the mechanics. A maintainer will review your PR and may suggest
adjustments before merging.
