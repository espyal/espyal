# espyal

<p align="center"><img src="assets/logo.png" alt="Espyal" width="360"></p>

Graph-based static analysis engine for CI/CD configuration. It parses every YAML file of a repository into a graph
database: the native YAML AST; a GitHub Actions semantic layer (workflows, triggers, jobs, steps, inputs, outputs, env,
permissions, conditions, and action, reusable workflow and command invocations); the native AST of every `${{ }}`
expression, parsed with GitHub's own expression parser; what each expression reference resolves to under GitHub's
context-availability rules; per-invocation bindings of local action and reusable workflow inputs and outputs; and
data flow (`READS`, `WRITES`, `FLOWS_TO`) through expressions, environments and invocations, with a context-sensitive
traversal that matches every return to its call. Inline `run:` scripts and repository shell files are parsed with
sh-syntax (mvdan/sh) into native Bash ASTs with shell semantics, reaching definitions and data flow, bound to the YAML
environment, `${{ }}` interpolations and the scripts they run (`bash x.sh`, `./x.sh`, `source`). Runner state
(GITHUB_ENV / GITHUB_OUTPUT records, files, artifacts, caches) is modelled as versioned resources. Repository JavaScript
(`.js`, `.mjs`, `.cjs`, node-shebang scripts) is parsed with @babel/parser into native ASTs with scopes, calls, modules
and data flow; local JavaScript actions (`runs.using: node*`) and `node f.js` runs from shell scripts are bound to their
inputs, arguments and environment, and `@actions/core` / `fs` / `process` effects reach the runner model. A registry
of source-cited action summaries models `actions/github-script` (whose inline `script:` is parsed as JavaScript),
`actions/checkout`, the artifact actions and `actions/cache` at verified versions only; every row a summary adds is
marked `source: "summary"`, and every other external action stays opaque. Nothing analysed is executed. Security
rules are not part of the engine: `espyal scan` runs the rules of a query pack you choose (`espyal-queries`) over the
graph and prints findings as text, JSON or SARIF 2.1.0.

## Install

Requires Node.js 22.18 or later.

```sh
git clone https://github.com/espyal/espyal.git
git clone https://github.com/espyal/espyal-queries.git   # the security rules
cd espyal
npm install
npm run build
npm link   # optional: puts `espyal` on PATH
```

## Usage

```sh
espyal graph generate ./repository --output graph.db   # --force to overwrite
espyal graph stats graph.db                            # --json for machine output
espyal graph inspect graph.db                          # repository and files
espyal graph inspect graph.db <nodeId>                 # one node, its relationships and source
espyal graph flow graph.db --from <nodeId>              # where a value goes (--to: where it comes from)
espyal graph flow graph.db --from <a> --to <b> --format json   # paths between, with invocation contexts
espyal graph export graph.db --format json             # or --format dot; -o <file>
espyal scan ./repository --queries ../espyal-queries     # findings; --format json|sarif, -o <file>, --db <file>
espyal graph findings graph.db --queries ../espyal-queries   # the same rules over an existing database
espyal rules list --queries ../espyal-queries          # the pack's rules (rules explain <id>: one rule)
```

The query pack comes from `--queries`, else `ESPYAL_QUERIES`, else an `espyal-queries` package installed next to
espyal. A pack inside the scanned repository is refused, so install espyal and the pack outside the checkout you scan
(globally, or in a separate tools directory), not as dependencies of that repository.

The database is LadybugDB (embedded, openCypher). Every node lives in one `Node` table:

```cypher
MATCH (s:Node {type: 'Step'})-[:CALLS_ACTION]->(a:Node {type: 'ExternalReference'})
RETURN s.file, s.line, a.name
```

Databases record their schema version; one from an older Espyal is refused (regenerate it).
Generation only reads files. It never executes workflows or scripts (shell code is parsed, never run) and never
downloads actions.

## Development

```sh
npm test          # vitest
npm run lint      # eslint + prettier --check
npm run build     # tsc -> build/
```

## Documentation

Read it at [espyal.com](https://espyal.com/intro): installation, CLI and API reference, graph schema, and how to write
query packs. Its source is in [espyal-docs](https://github.com/espyal/espyal-docs).

## Release

1. In one commit on `main`, set the version (`npm version <version> --no-git-tag-version`) and rename "Unreleased" in
   `CHANGELOG.md` to that version.
2. Tag the commit and push the tag: `git tag v<version> && git push origin v<version>`.

`.github/workflows/release.yml` tests and packs the tag, publishes it to npm through
[trusted publishing](https://docs.npmjs.com/trusted-publishers/) (no token is stored), and creates the GitHub release with
the package, its checksum and that version's changelog.

## Security

Report vulnerabilities by email to security@espyal.com. See [SECURITY.md](SECURITY.md).

## License

MIT, Copyright (c) 2026 Shriyans Sudhi. See [LICENSE](LICENSE).
