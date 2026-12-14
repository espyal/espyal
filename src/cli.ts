#!/usr/bin/env node
import { existsSync, statSync, writeFileSync } from "node:fs";
import { Command } from "commander";
import { exportGraph, inspect, stats, toDot } from "./commands.js";
import { generate } from "./generate.js";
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
    .description("Parse every YAML file in a repository into a graph database")
    .requiredOption("-o, --output <file>", "Graph database to create")
    .option("-f, --force", "Overwrite the output if it exists")
    .action(async (repository: string, opts: { output: string; force?: boolean }) => {
        if (!existsSync(repository) || !statSync(repository).isDirectory())
            throw new Error(`${repository} is not a directory`);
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
    .description("Counts of files, nodes, relationships, references, expressions, bindings and diagnostics")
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
            console.log("\ndiagnostics:");
            if (!s.diagnostics.length) console.log("  none");
            for (const x of s.diagnostics) row(x.count, `${x.language} ${x.code}`);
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

program.parseAsync().catch((e: Error) => {
    console.error(`[!] ${e.message}`);
    process.exit(1);
});
