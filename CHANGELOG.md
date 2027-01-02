# Changelog

## 0.7.1

- An expression with a line break inside a string no longer ends the analysis (`Value nan is not within INT64 range`,
  `incompatible STRUCT`). Its parts are located correctly, and no single value can stop the graph from loading.
- JavaScript on which the parser itself fails (`import("a", , )`) is reported as a syntax error of that file. So is a
  pattern with a method in it. Before, one such file ended the analysis.
- A program that reads an environment variable named like an object's own property (`constructor`) is analysed.
- Repositories with many or very large workflows take much less time: building the graph is two to three times faster,
  and so is loading it.
- No changes to the graph schema (9), the options or the output.

## 0.7.0

- Findings can be followed to what they lead to. Two new kinds of rule, `capability` (what somebody holds after a
  finding, such as write access to the repository) and `consequence` (where that arrives, such as a job that publishes a
  package), join findings across the workflows of a repository. Findings themselves do not change.
- `espyal scan` shows under a finding what it leads to, step by step. Each step is `confirmed`, `conditional`, `unknown`
  or `blocked` by a control that was read, and a chain says whether a person of the project has to act. JSON has
  `capabilities`, `sinks` and `chains`; SARIF has them in the properties.
- `--rules consequences/npm-publish` runs one such rule with the rules it needs.
- `espyal scan --github` also reads what the default branch requires: pull requests, approving reviews and checks.
- Library: `EsqCapabilityRule`, `EsqConsequenceRule`, `EsqChain` and the types they use; `defaultBranch` in the settings.
- The graph schema stays 9. Packs with the new rules need this version.

## 0.6.0

- `espyal scan --github [owner/name]` reads what only GitHub knows about the repository: environments and their
  protection, switched-off workflows, which events may start a workflow, and token defaults. Without the option nothing
  is asked. A token comes from `GITHUB_TOKEN`, `GH_TOKEN` or `--token-file`; without one, public facts are read.
- `espyal github settings <owner/name>` writes them as JSON, and `--settings <file>` uses such a file offline.
- Findings that need an event which these settings block, or a workflow that is switched off, are hidden, and their number
  is shown. `--show-blocked` shows them, with the setting (`blockedBy` in JSON and SARIF). GitHub blocks
  `pull_request_target` in public repositories by default; where it is not certain that this applies, a finding stays
  and has a note.
- What could not be read is unknown, and never counts as safe.
- Library: `fetchSettings`, `parseSettings`, `hideBlocked`, and `settings` in the options of `generate` and
  `openRepository`. `runRules` returns blocked findings, marked.
- Graph schema 9: `DeploymentEnvironment` and `RepositorySettings` nodes, `USES_ENVIRONMENT` and `LIVE_TRIGGER`
  relationships, `allowed`, `source` and `detail` of a `Trigger`. Query packs must declare schema 9: use espyal-queries
  0.6.0 or later.

## 0.5.0

- Commands whose work a configuration file defines are resolved to it: package scripts (npm, pnpm, yarn, bun, turbo,
  nx, lerna, deno, composer), make, just, task and mise, Python runners (tox, hatch, poe, pdm, pipenv, uv), hook
  managers (pre-commit, lefthook, lint-staged), container builds (docker, compose, buildx bake) and release tools
  (goreleaser, semantic-release, release-it, wrangler, dev containers). The code they run is analysed with the
  workflow, also through several tools: `npm run build`, `make deploy`, `./deploy.sh`. Nothing is executed.
- Tools whose configuration is a program (Gradle, Maven, ESLint, pytest, Terraform …) are linked to that file, with the
  reason why what they run is not resolved.
- Commands run by `npx`, `uv run`, `poetry run`, `timeout`, `xargs` and similar programs are seen as the command itself.
- `curl -o`, `wget -O`, `cp`, `mv` and the file operands of common filters are file reads and writes.
- `--max-command-depth` and `--max-command-targets` limit the analysis of configured commands. A limit that was reached
  is a `COMMAND_ANALYSIS_LIMIT` diagnostic.
- Graph schema 8: `BuildTarget`, `Hook` and `CommandModel` nodes, `RESOLVES_TO` and `CONFIGURED_BY` relationships,
  `effects` and `wrappers` of a `ShellCommand`. Query packs must declare schema 8: use espyal-queries 0.5.0 or later.
- An upload of several paths, one of them unknown, no longer stops the analysis.

## 0.4.0

- Rules can declare `red: true`, eligible for Espyal Red. It is in JSON results, SARIF rule properties and
  `espyal rules list`. It changes no result.

## 0.3.0

- The package is `@espyal/espyal` on npm. The command is still `espyal`, and so is the tool name in the results.
- The default query pack is downloaded: the `main` branch of espyal-queries, to `~/.espyal/espyal-queries`, on first use
  and when its `version.txt` is higher. `--queries` and `ESPYAL_QUERIES` work as before and download nothing.
- An `espyal-queries` package installed next to espyal is no longer looked up. Pass its directory with `--queries`.
- Package metadata links to the repository, the documentation and the issue tracker.
- The README has the public install steps, and there is a security policy.

## 0.2.0

First public release. See the [release notes](https://espyal.com/reference/release-notes).
