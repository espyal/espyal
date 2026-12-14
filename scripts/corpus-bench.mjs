// Measure graph generation over the ci-sast-pilot corpus (read-only; nothing in it is executed).
// Usage: npm run build && node scripts/corpus-bench.mjs <pilot>/benchmarks <out-dir> [case ...]
// Builds every variant in memory (timed), and writes a database for each listed case's variants to <out-dir>.
import { mkdirSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { generate, GraphDb, stats } from "../build/index.js";

const [root, outDir, ...cases] = process.argv.slice(2);
if (!root || !outDir) throw new Error("usage: corpus-bench.mjs <benchmarks dir> <out dir> [case ...]");
mkdirSync(outDir, { recursive: true });
const sets = ["synthetic", "historical", "held-out"];
const dirs = sets
    .flatMap((s) =>
        existsSync(join(root, s))
            ? readdirSync(join(root, s))
                  .sort()
                  .flatMap((c) => ["vulnerable", "patched"].map((v) => [s, c, v, join(root, s, c, v)]))
            : []
    )
    .filter(([, , , d]) => existsSync(d));

const totals = { variants: 0, files: 0, documents: 0, nodes: 0, edges: 0, ms: 0, diagnostics: 0, semantic: 0, ast: 0 };
const byType = {};
const refs = {};
let maxMs = 0;
for (const [, , , d] of dirs) {
    const { graph, summary } = generate(d);
    totals.variants++;
    totals.files += summary.files;
    totals.documents += summary.documents;
    totals.nodes += graph.nodes.size;
    totals.edges += graph.edges.length;
    totals.ms += summary.durationMs;
    maxMs = Math.max(maxMs, summary.durationMs);
    for (const n of graph.nodes.values()) {
        if (n.type === "Diagnostic") totals.diagnostics++;
        if (n.layer === "semantic") totals.semantic++;
        if (n.layer === "ast") totals.ast++;
    }
    for (const e of graph.edges) {
        byType[e.rel] = (byType[e.rel] ?? 0) + 1;
        if (["CALLS_ACTION", "CALLS_WORKFLOW", "DEPENDS_ON", "REFERS_TO"].includes(e.rel)) {
            const t = graph.node(e.to).type;
            const k = `${e.rel} -> ${t === "UnresolvedReference" || t === "ExternalReference" ? t : "resolved"}`;
            refs[k] = (refs[k] ?? 0) + 1;
        }
    }
}
console.log(
    JSON.stringify(
        {
            totals: { ...totals, ms: Math.round(totals.ms), maxMs: Math.round(maxMs) },
            relationships: byType,
            references: refs,
        },
        null,
        2
    )
);

for (const c of cases) {
    for (const [s, cs, v, d] of dirs.filter(([, cs]) => cs === c)) {
        const out = join(outDir, `${cs}-${v}.db`);
        const { graph, sources, summary } = generate(d);
        const t0 = performance.now();
        await GraphDb.write(out, graph, sources, { durationMs: Math.round(summary.durationMs) }, true);
        const writeMs = Math.round(performance.now() - t0);
        const db = await GraphDb.open(out);
        const st = await stats(db, out);
        await db.close();
        console.log(
            `${s}/${cs}/${v}: files ${st.files}, nodes ${st.nodes}, rels ${Object.values(st.relationships).reduce((a, b) => a + b, 0)}, build ${Math.round(summary.durationMs)} ms, write ${writeMs} ms, db ${statSync(out).size} bytes`
        );
    }
}
