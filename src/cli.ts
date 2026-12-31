#!/usr/bin/env node
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { Command, InvalidArgumentError } from "commander";
import { exportGraph, inspect, resources, stats, toDot } from "./commands.js";
import { FlowGraph, type FlowPath, type TraceResult } from "./flow.js";
import { SCHEMA_SOURCE } from "./gha/schema.js";
import { GraphDb } from "./store.js";

// One version for --version, Meta.generator and the findings output (query/run.ts reads the same file).
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
};

/** Open the database, run `fn`, always close; errors print as `[!]` and exit 1. */
const withDb = async (path: string, fn: (db: GraphDb) => Promise<void>) => {
    const db = await GraphDb.open(path);
    try {
        await fn(db);
    } finally {
        await db.close();
    }
};
/** A non-negative integer option value; anything else is a usage error (exit 1). */
const count = (v: string) => {
    if (!/^\d+$/.test(v)) throw new InvalidArgumentError("expected a non-negative integer");
    return Number(v);
};
const out = (s: string, file?: string) => (file ? writeFileSync(file, s) : process.stdout.write(s));

const program = new Command()
    .name("espyal")
    .version(pkg.version)
    .description("Graph-based static analysis for CI/CD configuration");
const graph = program.command("graph").description("Generate and inspect repository graphs");

type Limits = { maxCommandDepth?: number; maxCommandTargets?: number };
/** Limits of the commands that configuration files define (package scripts, makefiles, hooks …). */
const limitOptions = (c: Command) =>
    c
        .option("--max-command-depth <n>", "Most nested commands defined by configuration files (default: 16)", count)
        .option(
            "--max-command-targets <n>",
            "Most commands defined by configuration files to analyse (default: 2000)",
            count
        );

type GithubOptions = { github?: string | true; settings?: string; tokenFile?: string };
/** Where the repository's settings on GitHub come from. Without these options nothing is asked. */
const settingsOptions = (c: Command) =>
    c
        .option(
            "--github [owner/name]",
            "Read the repository's settings from GitHub (default: the repository of the origin remote)"
        )
        .option("--settings <file>", "Use settings that `espyal github settings` wrote; nothing is asked")
        .option("--token-file <file>", TOKEN_FILE);
const TOKEN_FILE = "File with a GitHub token (default: $GITHUB_TOKEN or $GH_TOKEN; without one, only public facts)";

/** Ask GitHub for a repository's settings. */
async function fromGithub(name: string, o: { tokenFile?: string }) {
    const { fetchSettings, githubApi, githubRequest } = await import("./github/settings.js");
    const token = (
        o.tokenFile ? readFileSync(o.tokenFile, "utf8") : process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ""
    ).trim();
    const { url, githubCom } = githubApi();
    return fetchSettings(githubRequest(url, token), name, { admin: !!token, githubCom });
}

/** The settings the options ask for, if any. */
async function settingsOf(directory: string, o: GithubOptions) {
    if (o.settings && o.github) throw new Error("--github and --settings exclude each other");
    if (!o.settings && !o.github) return undefined;
    const { githubApi, originRepository, parseSettings } = await import("./github/settings.js");
    if (o.settings) return parseSettings(readFileSync(o.settings, "utf8"));
    const { host } = githubApi();
    const name = o.github === true ? originRepository(directory, host) : o.github!;
    if (!name) throw new Error(`no origin remote on ${host} in ${directory}: use --github <owner/name>`);
    return fromGithub(name, o);
}

program
    .command("github")
    .description("Read what only GitHub knows about a repository")
    .command("settings <owner/name>")
    .description("Write a repository's environments, workflow states, event policies and token defaults as JSON")
    .option("-o, --output <file>", "Write to a file instead of stdout")
    .option("--token-file <file>", TOKEN_FILE)
    .action(async (name: string, o: { output?: string; tokenFile?: string }) => {
        out(JSON.stringify(await fromGithub(name, o), null, 2) + "\n", o.output);
    });

settingsOptions(
    limitOptions(
        graph
            .command("generate <repository>")
            .description("Parse every YAML, shell and JavaScript file in a repository into a graph database")
            .requiredOption("-o, --output <file>", "Graph database to create")
            .option("-f, --force", "Overwrite the output if it exists")
    )
).action(async (repository: string, opts: { output: string; force?: boolean } & Limits & GithubOptions) => {
    if (!existsSync(repository) || !statSync(repository).isDirectory())
        throw new Error(`${repository} is not a directory`);
    // Loaded here only: the generator pulls in the shell parser (WASM), which inspection commands do not need.
    const { generate } = await import("./generate.js");
    const {
        sources,
        graph: g,
        summary,
    } = generate(repository, {
        maxCommandDepth: opts.maxCommandDepth,
        maxCommandTargets: opts.maxCommandTargets,
        settings: await settingsOf(repository, opts),
    });
    const t0 = performance.now();
    await GraphDb.write(
        opts.output,
        g,
        sources,
        {
            generator: `espyal ${pkg.version}`,
            schema: SCHEMA_SOURCE,
            ...summary,
            durationMs: Math.round(summary.durationMs),
        },
        opts.force
    );
    const writeMs = Math.round(performance.now() - t0);
    const diags = [...g.nodes.values()].filter((n) => n.type === "Diagnostic").length;
    console.log(
        `[i] ${summary.files} file(s), ${summary.documents} document(s), ${g.nodes.size} nodes, ${g.edges.length} relationships, ${diags} diagnostic(s)`
    );
    console.log(
        `[i] graph built in ${Math.round(summary.durationMs)} ms, written in ${writeMs} ms to ${opts.output} (${statSync(opts.output).size} bytes)`
    );
});

graph
    .command("inspect <db> [nodeId]")
    .description("Show a node with its relationships and source; without an id, the repository's files")
    .action((db: string, id: string | undefined) =>
        withDb(db, async (d) => {
            const r = await inspect(d, id);
            if (!r) throw new Error(`no node ${id}`);
            out(JSON.stringify(r, null, 2) + "\n");
        })
    );

graph
    .command("stats <db>")
    .description(
        "Counts of files, nodes, relationships, references, expressions, bindings, shell scripts, JavaScript and diagnostics"
    )
    .option("--json", "Print JSON")
    .action((db: string, opts: { json?: boolean }) =>
        withDb(db, async (d) => {
            const s = await stats(d, db);
            if (opts.json) return void out(JSON.stringify(s, null, 2) + "\n");
            const row = (n: number | string, k: string) => console.log(`  ${String(n).padStart(9)}  ${k}`);
            console.log(`files: ${s.files}, documents: ${s.documents}, nodes: ${s.nodes}`);
            console.log(
                `generation: ${s.generationMs ?? "?"} ms, database: ${s.databaseBytes} bytes\n\nnodes by layer / language / type:`
            );
            for (const n of s.nodesByLanguageAndType) row(n.count, `${n.layer} / ${n.language ?? "-"} / ${n.type}`);
            console.log("\nrelationships:");
            for (const [k, n] of Object.entries(s.relationships)) row(n, k);
            console.log("\nreferences (resolved / external / unresolved):");
            for (const [k, r] of Object.entries(s.references)) row(`${r.resolved}/${r.external}/${r.unresolved}`, k);
            const x = s.expressions;
            console.log(
                `\nexpressions: ${x.expressions}, expression AST nodes: ${x.astNodes}, references: ${x.references}`
            );
            for (const [k, n] of Object.entries(x.byResolution)) row(n, k);
            console.log(
                `bindings: ${x.bindings.inputs} input, ${x.bindings.outputs} output, at ${x.bindings.sites} invocation site(s)`
            );
            const ac = s.actions;
            console.log(
                `external actions: ${ac.summary} summarised, ${ac.opaque} opaque (${ac.unsupported} at an unsupported version)`
            );
            for (const [k, n] of Object.entries(ac.byModel)) row(n, k);
            const f = s.flows;
            console.log(
                `\ndata flow: ${f.flows} FLOWS_TO, ${s.relationships.READS} READS, ${s.relationships.WRITES} WRITES`
            );
            for (const [k, by] of Object.entries({
                kind: f.byKind,
                certainty: f.byCertainty,
                call: f.byCall,
                channel: f.byChannel,
            }))
                console.log(
                    `  ${k}: ${Object.entries(by)
                        .map(([x, n]) => `${x} ${n}`)
                        .join(", ")}`
                );
            const sh = s.shell;
            console.log(
                `\nshell: inline scripts ${sh.inline.parsed} parsed, ${sh.inline.unsupported} unsupported, ${sh.inline.ambiguous} ambiguous, ${sh.inline.parseErrors} with syntax errors; shell files ${sh.files.parsed} parsed, ${sh.files.unsupported} unsupported, ${sh.files.parseErrors} with syntax errors; ${sh.astNodes} bash AST nodes, ${sh.interpolations} interpolations`
            );
            const js = s.javascript;
            console.log(
                `javascript: ${js.files} files, ${js.parsed} parsed, ${js.notParsed} not parsed (too large or too deeply nested), ${js.syntaxErrors} with syntax errors; ${js.astNodes} javascript AST nodes`
            );
            const rs = s.runner;
            const list = (o: Record<string, number>) =>
                Object.entries(o)
                    .map(([x, n]) => `${x} ${n}`)
                    .join(", ") || "none";
            console.log(
                `\nrunner: ${rs.resources} resources (${list(rs.byKind)}), ${rs.symbolic} symbolic; ${rs.versions} versions (${list(rs.byContent)}), ${rs.dropped} dropped`
            );
            console.log(`  records: ${list(rs.records)}`);
            console.log("\ndiagnostics:");
            if (!s.diagnostics.length) console.log("  none");
            for (const x of s.diagnostics) row(x.count, `${x.language} ${x.code}`);
        })
    );

graph
    .command("flow <db>")
    .description("Context-sensitive data-flow paths from a node, to a node, or between nodes")
    .option("--from <ids...>", "Start node id(s): forward, to every place the value stops")
    .option("--to <ids...>", "End node id(s): backward, from every origin (with --from: paths between)")
    .option("--context <sites>", "Comma-separated invocation sites (Step / Job ids, outermost first) to start in")
    .option("--max-depth <n>", "Most hops per path", count, 100)
    .option("--max-call-depth <n>", "Most nested invocations on a path", count, 8)
    .option("--max-paths <n>", "Most paths to print", count, 200)
    .option("--format <format>", "text or json", "text")
    .action(
        (
            db: string,
            o: {
                from?: string[];
                to?: string[];
                context?: string;
                maxDepth: number;
                maxCallDepth: number;
                maxPaths: number;
                format: string;
            }
        ) =>
            withDb(db, async (d) => {
                if (!["json", "text"].includes(o.format)) throw new Error(`unknown format ${o.format} (text, json)`);
                const fg = await FlowGraph.fromDb(d);
                const r = fg.trace({
                    from: o.from,
                    to: o.to,
                    context: o.context ? o.context.split(",") : [],
                    maxDepth: o.maxDepth,
                    maxCallDepth: o.maxCallDepth,
                    maxPaths: o.maxPaths,
                });
                out(o.format === "json" ? JSON.stringify(r, null, 2) + "\n" : flowText(fg, r));
            })
    );

graph
    .command("resources <db>")
    .description("Runner-managed state: each resource with its versions, their writers and readers")
    .option("--json", "Print JSON")
    .action((db: string, opts: { json?: boolean }) =>
        withDb(db, async (d) => {
            const rs = await resources(d);
            if (opts.json) return void out(JSON.stringify(rs, null, 2) + "\n");
            const loc = (o: { type: string; name: string | null; file: string | null; line: number | null }) =>
                `${o.type}${o.name !== null ? ` ${JSON.stringify(o.name)}` : ""}${o.file ? ` ${o.file}:${o.line}` : ""}`;
            const lines = [`${rs.length} resource(s)`];
            for (const r of rs) {
                lines.push(
                    "",
                    `${r.kind}${r.base ? ` (${r.base})` : ""} ${r.name === null ? "(symbolic)" : JSON.stringify(r.name)} in ${r.scope.type} ${JSON.stringify(r.scope.name ?? r.scope.id)}`
                );
                r.versions.forEach((v, i) => {
                    const label = v.step && (v.step.name ?? v.step.stepId);
                    const step = !v.step
                        ? "job start"
                        : label
                          ? `step ${JSON.stringify(label)}`
                          : `the step at line ${v.step.line}`;
                    lines.push(
                        `  ${i + 1}. after ${step}: ${v.certainty}, content ${v.content}${v.dropped ? ", dropped" : ""}${v.reason ? ` (${v.reason})` : ""}`
                    );
                    for (const w of v.writers) lines.push(`     written by ${loc(w)}`);
                    for (const x of v.readers) lines.push(`     read by ${loc(x)}`);
                });
            }
            out(lines.join("\n") + "\n");
        })
    );

graph
    .command("export <db>")
    .description("Export every node and relationship")
    .option("--format <format>", "json or dot", "json")
    .option("-o, --output <file>", "Write to a file instead of stdout")
    .action((db: string, opts: { format: string; output?: string }) =>
        withDb(db, async (d) => {
            if (!["json", "dot"].includes(opts.format)) throw new Error(`unknown format ${opts.format} (json, dot)`);
            const g = await exportGraph(d);
            out(opts.format === "dot" ? toDot(g) : JSON.stringify(g, null, 2) + "\n", opts.output);
        })
    );

// Query packs (Phase 8). Loaded only by these commands, so graph commands need no pack and no query code.
type QueryOpts = {
    format: string;
    queries?: string;
    rules?: string;
    output?: string;
    timings?: boolean;
    showBlocked?: boolean;
};
const queryOptions = (c: Command) =>
    c
        .option("--format <format>", "text, json or sarif", "text")
        .option(
            "--queries <dir>",
            "Query pack (default: $ESPYAL_QUERIES, else ~/.espyal/espyal-queries, downloaded and kept up to date)"
        )
        .option("--rules <selection>", "Comma-separated rule set names and rule ids (default: every rule)")
        .option("-o, --output <file>", "Write to a file instead of stdout")
        .option(
            "--show-blocked",
            "Also show findings that settings of the repository on GitHub keep from being reachable"
        )
        .option("--timings", "Print phase timings, peak RSS and output size to stderr");

/** Load the pack and the rules `--rules` selects; an invalid pack exits 2. */
async function packRules(o: QueryOpts, scanned?: string) {
    const { loadQueryPack, resolvePack, selectRules, QueryPackError } = await import("./query/load.js");
    const { updateSnapshot } = await import("./query/snapshot.js");
    const dir = o.queries || process.env.ESPYAL_QUERIES || (await updateSnapshot());
    const pack = await loadQueryPack(resolvePack(dir, scanned));
    if (pack.errors.length)
        throw new QueryPackError(
            `query pack ${pack.manifest.name}@${pack.manifest.version} is invalid:\n${pack.errors.map((e) => `    ${e}`).join("\n")}`
        );
    return { pack, ...selectRules(pack.rules, o.rules) };
}

/** Check, run and print; exit 3 when a rule failed. */
async function findings(
    o: QueryOpts,
    load: (t: Record<string, number>) => Promise<{ db: GraphDb; flow?: FlowGraph }>,
    scanned?: string
) {
    if (!["text", "json", "sarif"].includes(o.format))
        throw new Error(`unknown format ${o.format} (text, json, sarif)`);
    const start = performance.now();
    const t: Record<string, number> = {};
    let mark = performance.now();
    const lap = (k: string) => {
        t[k] = (t[k] ?? 0) + performance.now() - mark;
        mark = performance.now();
    };
    const { pack, rules, report } = await packRules(o, scanned);
    lap("rule loading/initialization");
    const target = await load(t);
    mark = performance.now();
    try {
        const { checkCypher, hideBlocked, runRules } = await import("./query/run.js");
        const { QueryPackError } = await import("./query/load.js");
        const bad = await checkCypher(target.db, rules);
        if (bad.length)
            throw new QueryPackError(
                `query pack ${pack.manifest.name}@${pack.manifest.version}: queries do not compile:\n${bad.map((e) => `    ${e}`).join("\n")}`
            );
        lap("rule loading/initialization");
        const run = { analysisMs: 0, normalizationMs: 0 };
        const every = await runRules(target, rules, {
            pack: { name: pack.manifest.name, version: pack.manifest.version },
            report,
            timings: run,
        });
        const result = o.showBlocked ? every : hideBlocked(every);
        const fmt = await import("./query/format.js");
        const text =
            o.format === "json"
                ? fmt.toJson(result)
                : o.format === "sarif"
                  ? JSON.stringify(fmt.toSarif(result), null, 2) + "\n"
                  : fmt.formatText(result);
        mark = performance.now();
        out(text, o.output);
        t["security analysis"] = run.analysisMs;
        t["finding normalization"] = run.normalizationMs + (performance.now() - mark);
        if (o.timings) {
            const ms = (x: number) => `${Math.round(x)} ms`;
            const lines = Object.entries(t).map(([k, v]) => `[t] ${k}: ${ms(v)}`);
            lines.push(
                `[t] total: ${ms(performance.now() - start)}`,
                `[t] peak RSS: ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`,
                `[t] output: ${Buffer.byteLength(text)} bytes`
            );
            console.error(lines.join("\n"));
        }
        for (const e of result.errors) console.error(`[!] rule ${e.ruleId} failed: ${e.message}`);
        if (result.errors.length) process.exitCode = 3;
    } finally {
        await target.db.close();
    }
}

settingsOptions(
    limitOptions(
        queryOptions(
            program
                .command("scan <repository>")
                .description(
                    "Build a repository's graph and run a query pack's rules over it (findings are never stored)"
                )
                .option("--db <file>", "Also write the graph database to this file (reusable with `graph findings`)")
        )
    )
).action(async (repository: string, o: QueryOpts & { db?: string } & Limits & GithubOptions) => {
    if (!existsSync(repository) || !statSync(repository).isDirectory())
        throw new Error(`${repository} is not a directory`);
    // Checked before any work; scan has no --force (GraphDb.write's message would suggest one).
    if (o.db && existsSync(o.db)) throw new Error(`${o.db} exists: scan --db never overwrites a database`);
    const settings = await settingsOf(repository, o);
    return findings(
        o,
        async (t) => {
            const { generate } = await import("./generate.js");
            const t0 = performance.now();
            const {
                sources,
                graph: g,
                summary,
                parseMs,
            } = generate(repository, {
                maxCommandDepth: o.maxCommandDepth,
                maxCommandTargets: o.maxCommandTargets,
                settings,
            });
            const read = performance.now() - t0 - summary.durationMs;
            t["source parsing"] = read + parseMs;
            t["graph construction"] = summary.durationMs - parseMs;
            const meta = { generator: `espyal ${pkg.version}`, schema: SCHEMA_SOURCE, ...summary };
            const t1 = performance.now();
            let db: GraphDb;
            if (o.db) {
                await GraphDb.write(o.db, g, sources, { ...meta, durationMs: Math.round(summary.durationMs) });
                db = await GraphDb.open(o.db);
                t["DB persistence"] = performance.now() - t1;
            } else db = await GraphDb.memory(g, sources, meta);
            const t2 = performance.now();
            const flow = FlowGraph.fromGraph(g);
            t["rule loading/initialization"] += performance.now() - t2;
            if (!o.db) t["graph construction"] += t2 - t1; // the in-memory database is part of building the graph
            return { db, flow };
        },
        repository
    );
});

queryOptions(
    graph
        .command("findings <db>")
        .description("Run a query pack's rules over an existing graph database (opened read-only)")
).action((db: string, o: QueryOpts) =>
    findings(o, async (t) => {
        const t0 = performance.now();
        const d = await GraphDb.open(db);
        t["graph loading"] = performance.now() - t0;
        return { db: d }; // the flow graph is loaded from it only if a flow rule runs
    })
);

const rules = program.command("rules").description("Inspect a query pack's rules");
rules
    .command("list")
    .description("The pack's name, version, compatibility, rule sets and rules")
    .option("--queries <dir>", "Query pack (default: $ESPYAL_QUERIES, else ~/.espyal/espyal-queries)")
    .option("--json", "Print JSON")
    .action(async (o: { queries?: string; json?: boolean }) => {
        const { pack } = await packRules({ format: "text", queries: o.queries });
        const all = pack.rules;
        const { ruleMeta } = await import("./query/validate.js");
        const metas = all.map(ruleMeta).sort((a, b) => (a.id < b.id ? -1 : 1));
        if (o.json) return void out(JSON.stringify({ pack: pack.manifest, rules: metas }, null, 2) + "\n");
        const sets = [...new Set(metas.flatMap((r) => r.ruleset ?? []))].sort();
        const m = pack.manifest;
        const lines = [
            `${m.name}@${m.version} (${pack.root}): query API ${JSON.stringify(m.queryApi)}, graph schema ${JSON.stringify(m.graphSchema)}`,
            `rule sets: ${sets.join(", ") || "none"}`,
            `${metas.length} rule(s):`,
            ...metas.map(
                (r) =>
                    `  ${r.id}  ${r.kind} ${r.severity}${r.ruleset?.length ? ` [${r.ruleset.join(", ")}]` : ""}${r.red ? " red" : ""}  ${r.name}`
            ),
        ];
        out(lines.join("\n") + "\n");
    });
rules
    .command("explain <id>")
    .description("A rule's metadata and queries")
    .option("--queries <dir>", "Query pack (default: $ESPYAL_QUERIES, else ~/.espyal/espyal-queries)")
    .action(async (id: string, o: { queries?: string }) => {
        const { pack } = await packRules({ format: "text", queries: o.queries });
        const all = pack.rules;
        const r = all.find((x) => x.id === id);
        if (!r) throw new Error(`no rule ${id} in ${pack.manifest.name}@${pack.manifest.version}`);
        out(JSON.stringify(r, null, 2) + "\n");
    });

function flowText(fg: FlowGraph, r: TraceResult) {
    const at = (id: string) => {
        const n = fg.nodes.get(id)!;
        const where = n.file ? ` ${n.file}:${n.line}:${n.col}` : "";
        const label = n.name ?? n.value;
        return `${n.type}${label !== null ? ` ${JSON.stringify(label)}` : ""}${where}`;
    };
    const ctx = (c: string[]) => (c.length ? c.map(at).join(" > ") : "(none)");
    const lines = [
        `${r.direction} ${r.from.length ? `from ${r.from.map(at).join(", ")}` : ""}${r.from.length && r.to.length ? " " : ""}${r.to.length ? `to ${r.to.map(at).join(", ")}` : ""}`,
        `${r.paths.length} path(s)${r.truncated ? " (truncated)" : ""}, ${r.states} state(s) visited, starting context ${ctx(r.context)}`,
    ];
    r.paths.forEach((p: FlowPath, i) => {
        lines.push(
            "",
            `path ${i + 1}: ${p.hops} hop(s), ${p.certainty}${p.contextDependent ? ", context-dependent" : ""}; ends: ${p.end.kind} (${p.end.detail})`
        );
        let last = "";
        p.nodes.forEach((n, j) => {
            const c = n.context.join(",");
            if (c !== last || j === 0) lines.push(`    context: ${ctx(n.context)}`);
            last = c;
            lines.push(`  ${at(n.id)}${n.resolution ? ` [${n.resolution}]` : ""}`);
            const e = p.edges[j];
            if (!e) return;
            const extra = [
                e.call && `${e.call} ${e.site}`,
                e.channel,
                e.function && `${e.function} arg ${e.arg}`,
                e.unknownCaller && "unknown caller",
            ]
                .filter(Boolean)
                .join(", ");
            lines.push(`    | ${e.kind} ${e.certainty} via ${e.via}${extra ? ` (${extra})` : ""}`);
        });
    });
    if (r.incomplete.length) {
        lines.push("", "incomplete:");
        for (const x of r.incomplete) lines.push(`  ${at(x.node)}: ${x.reason}`);
    }
    return lines.join("\n") + "\n";
}

program.parseAsync().catch((e: Error & { exitCode?: number }) => {
    console.error(`[!] ${e.message}`);
    process.exit(e.exitCode ?? 1);
});
