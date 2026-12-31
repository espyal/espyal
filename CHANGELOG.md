# Changelog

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
