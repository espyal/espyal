#!/usr/bin/env node
import { existsSync, statSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import { exportGraph, inspect, resources, stats, toDot } from "./commands.js";
import { FlowGraph, type FlowPath, type TraceResult } from "./flow.js";
import { SCHEMA_SOURCE } from "./gha/schema.js";
import { GraphDb } from "./store.js";

const pkg = { name: "espyal", version: "0.1.0" };

/** Open the database, run `fn`, always close; errors print as `[!]` and exit 1. */
const withDb = async (path: string, fn: (db: GraphDb) => Promise<void>) => {
    const db = await GraphDb.open(path);
    try {
        await fn(db);
    } finally {
        await db.close();
    }
};
const out = (s: string, file?: string) => (file ? writeFileSync(file, s) : process.stdout.write(s));

const program = new Command()
    .name(pkg.name)
    .version(pkg.version)
    .description("Graph-based static analysis for CI/CD configuration");
const graph = program.command("graph").description("Generate and inspect repository graphs");

graph
    .command("generate <repository>")
    .description("Parse every YAML, shell and JavaScript file in a repository into a graph database")
    .requiredOption("-o, --output <file>", "Graph database to create")
    .option("-f, --force", "Overwrite the output if it exists")
    .action(async (repository: string, opts: { output: string; force?: boolean }) => {
        if (!existsSync(repository) || !statSync(repository).isDirectory())
            throw new Error(`${repository} is not a directory`);
        // Loaded here only: the generator pulls in the shell parser (WASM), which inspection commands do not need.
        const { generate } = await import("./generate.js");
        const { sources, graph: g, summary } = generate(repository);
        const t0 = performance.now();
        await GraphDb.write(
            opts.output,
            g,
            sources,
            {
                generator: `${pkg.name} ${pkg.version}`,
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
    .option("--max-depth <n>", "Most hops per path", "100")
    .option("--max-call-depth <n>", "Most nested invocations on a path", "8")
    .option("--max-paths <n>", "Most paths to print", "200")
    .option("--format <format>", "text or json", "text")
    .action(
        (
            db: string,
            o: {
                from?: string[];
                to?: string[];
                context?: string;
                maxDepth: string;
                maxCallDepth: string;
                maxPaths: string;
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
                    maxDepth: Number(o.maxDepth),
                    maxCallDepth: Number(o.maxCallDepth),
                    maxPaths: Number(o.maxPaths),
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

program.parseAsync().catch((e: Error) => {
    console.error(`[!] ${e.message}`);
    process.exit(1);
});
