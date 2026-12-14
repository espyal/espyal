// Measure graph generation over the ci-sast-pilot corpus (read-only; nothing in it is executed).
// Usage: npm run build && node scripts/corpus-bench.mjs <pilot>/benchmarks <out-dir> [case ... | --all]
// Builds every variant in memory (timed) and prints totals; writes a database per variant of each listed case (or of
// every variant with --all) to <out-dir>. Each variant is its own repository and its own database: no two fixture
// repositories ever share a graph, so nothing can resolve across them.
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { generate, GraphDb } from "../build/index.js";

const [root, outDir, ...cases] = process.argv.slice(2);
if (!root || !outDir) throw new Error("usage: corpus-bench.mjs <benchmarks dir> <out dir> [case ... | --all]");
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

const EXPR = "github-actions-expression";
const totals = {
    variants: 0,
    files: 0,
    documents: 0,
    nodes: 0,
    edges: 0,
    ms: 0,
    diagnostics: 0,
    semantic: 0,
    synthetic: 0,
    ast: 0,
    expressions: 0,
    expressionAst: 0,
};
const byType = {};
const refs = {};
const resolutions = {};
const precision = {};
const reasons = {};
// Local: bindings to a definition in the repository; external: to an external callee's input/output identity.
const bindings = {
    localInputs: 0,
    localDefaults: 0,
    localInherited: 0,
    localOutputs: 0,
    externalInputs: 0,
    externalOutputs: 0,
    localSitesWithBindings: 0,
    externalSites: 0,
    cyclic: 0,
};
const boundaries = { externalCallees: 0, externalInputIdentities: 0, externalOutputIdentities: 0, opaqueScripts: 0 };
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
        if (n.layer === "synthetic") totals.synthetic++;
        if (n.layer === "ast") totals.ast++;
        if (n.layer === "ast" && n.language === EXPR) totals.expressionAst++;
        if (n.type === "Expression") {
            totals.expressions++;
            const p = JSON.parse(n.props).precision;
            precision[p] = (precision[p] ?? 0) + 1;
        }
        if (n.type === "Script") boundaries.opaqueScripts++;
        if (n.type === "ExternalReference") {
            const k = JSON.parse(n.props).kind;
            if (k === "input") boundaries.externalInputIdentities++;
            else if (k === "output") boundaries.externalOutputIdentities++;
            else boundaries.externalCallees++;
        }
    }
    const seen = new Set();
    const sites = { local: new Set(), external: new Set() };
    for (const e of graph.edges) {
        byType[e.rel] = (byType[e.rel] ?? 0) + 1;
        const t = graph.node(e.to).type;
        if (e.rel === "REFERS_TO" && graph.node(e.from).language === EXPR) {
            if (seen.has(e.from)) continue;
            seen.add(e.from);
            const p = JSON.parse(e.props);
            resolutions[p.resolution] = (resolutions[p.resolution] ?? 0) + 1;
            if (p.resolution !== "exact") {
                const why = `${p.resolution} ${p.context}${p.reason ? `: ${p.reason.replace(/\b(id|variable|input|output|job|step) \S+(?= (in|is|has)\b|$)/, "$1 <name>")}` : ""}${t === "Secret" || t === "Variable" || t === "CallOutput" ? ` (${t})` : ""}`;
                reasons[why] = (reasons[why] ?? 0) + 1;
            }
            continue;
        }
        if (["CALLS_ACTION", "CALLS_WORKFLOW", "DEPENDS_ON", "REFERS_TO"].includes(e.rel)) {
            const k = `${e.rel} -> ${t === "UnresolvedReference" || t === "ExternalReference" ? t : "resolved"}`;
            refs[k] = (refs[k] ?? 0) + 1;
            if (e.rel !== "DEPENDS_ON" && e.rel !== "REFERS_TO") {
                if (t === "ExternalReference") sites.external.add(e.from);
                if (e.props?.includes('"cyclic":true')) bindings.cyclic++;
            }
        }
        if (e.rel === "BINDS_INPUT" || e.rel === "BINDS_OUTPUT") {
            const p = JSON.parse(e.props);
            const ext = t === "ExternalReference" || graph.node(e.from).type === "ExternalReference";
            if (ext) bindings[e.rel === "BINDS_OUTPUT" ? "externalOutputs" : "externalInputs"]++;
            else if (e.rel === "BINDS_OUTPUT") bindings.localOutputs++;
            else if (p.default) bindings.localDefaults++;
            else if (p.inherited) bindings.localInherited++;
            else bindings.localInputs++;
            if (!ext) sites.local.add(p.site);
        }
    }
    bindings.localSitesWithBindings += sites.local.size;
    bindings.externalSites += sites.external.size;
}
console.log(
    JSON.stringify(
        {
            totals: { ...totals, ms: Math.round(totals.ms), maxMs: Math.round(maxMs) },
            relationships: byType,
            references: refs,
            expressionReferences: resolutions,
            expressionPrecision: precision,
            nonExactReasons: Object.fromEntries(Object.entries(reasons).sort((a, b) => b[1] - a[1])),
            bindings,
            boundaries,
        },
        null,
        2
    )
);

const all = cases.includes("--all");
const writes = { count: 0, ms: 0, maxMs: 0, bytes: 0, minBytes: Infinity, maxBytes: 0 };
for (const [s, cs, v, d] of dirs.filter(([, cs]) => all || cases.includes(cs))) {
    const out = join(outDir, `${cs}-${v}.db`);
    const { graph, sources, summary } = generate(d);
    const t0 = performance.now();
    await GraphDb.write(out, graph, sources, { durationMs: Math.round(summary.durationMs) }, true);
    const writeMs = performance.now() - t0;
    const bytes = statSync(out).size;
    writes.count++;
    writes.ms += writeMs;
    writes.maxMs = Math.max(writes.maxMs, writeMs);
    writes.bytes += bytes;
    writes.minBytes = Math.min(writes.minBytes, bytes);
    writes.maxBytes = Math.max(writes.maxBytes, bytes);
    if (!all)
        console.log(
            `${s}/${cs}/${v}: files ${summary.files}, nodes ${graph.nodes.size}, rels ${graph.edges.length}, build ${Math.round(summary.durationMs)} ms, write ${Math.round(writeMs)} ms, db ${bytes} bytes`
        );
}
if (writes.count)
    console.log(
        `databases: ${writes.count}, write total ${Math.round(writes.ms)} ms, mean ${Math.round(writes.ms / writes.count)} ms, max ${Math.round(writes.maxMs)} ms; size total ${writes.bytes} bytes, mean ${Math.round(writes.bytes / writes.count)}, min ${writes.minBytes}, max ${writes.maxBytes}`
    );
