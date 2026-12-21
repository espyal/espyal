// Measure graph generation over the ci-sast-pilot corpus (read-only; nothing in it is executed).
// Usage: npm run build && node scripts/corpus-bench.mjs <pilot>/benchmarks <out-dir> [case ... | --all]
// Builds every variant in memory (timed) and prints totals; writes a database per variant of each listed case (or of
// every variant with --all) to <out-dir>. Each variant is its own repository and its own database: no two fixture
// repositories ever share a graph, so nothing can resolve across them.
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { jsEffect, mayWrite, shellEffect } from "../build/actions/effects.js";
import { FlowGraph, generate, GraphDb } from "../build/index.js";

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
// Data flow: FLOWS_TO by property; categories; boundaries; and context-sensitive traversal cost and outcomes.
const flows = {
    total: 0,
    interFile: 0,
    localInterAction: 0,
    localInterWorkflow: 0,
    externalArguments: 0,
    externalOutputs: 0,
    byKind: {},
    byCertainty: {},
    byCall: {},
    byChannel: {},
    byVia: {},
    byCrosses: {},
};
const flowNodes = { environmentEntries: 0, commandOutputs: 0, implicitInputs: 0, implicitInputsBound: 0 };
const traversal = {
    traces: 0,
    ms: 0,
    maxMs: 0,
    paths: 0,
    contextDependentPaths: 0,
    states: 0,
    incomplete: 0,
    sinks: {},
    endKinds: {},
};
// JavaScript (Phase 6): files, AST and semantic nodes, local actions, node invocations, module references, calls,
// access and flow edges, cross-language flows, runner operations, YAML origins whose forward trace reaches JS.
const JS = "javascript";
const javascript = {
    files: 0,
    parsed: 0,
    notParsed: 0,
    filesWithSyntaxErrors: 0,
    astNodes: 0,
    semanticNodes: {},
    actions: {}, // local node actions by program status (analysed / not-parsed / missing)
    nodeInvocations: {}, // CALLS_SCRIPT with language javascript, by target (parsed module / other file / unresolved)
    imports: {},
    calls: {},
    edges: { READS: 0, WRITES: 0, FLOWS_TO: 0 },
    crossLanguageFlows: {},
    runnerOperations: {}, // JS node -[WRITES|READS]-> ResourceVersion / CallOutput, by relationship and channel
    yamlOriginsIntoJs: 0,
};
// Shell: inline scripts and shell files, parsed (CONTAINS a bash root) or not and why; bash AST nodes; interpolations.
const shell = {
    inline: { parsed: 0, unsupported: 0, ambiguous: 0, parseErrors: 0 },
    files: { parsed: 0, unsupported: 0, parseErrors: 0 },
    astNodes: 0,
    interpolations: 0,
    semanticNodes: {},
    commandKinds: {},
    scriptCalls: { execute: 0, source: 0, interpreter: 0, unresolved: {} },
    runnerFileWrites: {},
    edges: { READS: 0, WRITES: 0, FLOWS_TO: 0 }, // bash-sourced
    crossLanguageFlows: {}, // FLOWS_TO between languages, by "from -> to"
    crossFileShellFlows: 0, // FLOWS_TO between bash nodes of different files
    yamlOriginsIntoShellFiles: 0, // YAML Input / EnvVar / ContextProperty origins whose forward trace reaches a shell file
    yamlOrigins: 0,
};
// Runner state (Phase 5): resources and versions, records by runner file, file reads by what they see, and Phase 2
// `runtime` env references that now receive a GITHUB_ENV version.
const runner = {
    resourcesByKind: {},
    fileResourcesByBase: {},
    symbolicByKind: {},
    versionsByContent: {},
    versionsByCertainty: {},
    dropped: 0,
    recordsByFile: {},
    fileReads: {}, // FileRead / source READS: written (a version from a write), initial, symbolic, none
    runtimeEnvReferences: 0,
    runtimeEnvResolved: 0,
};
// Phase 7: external action summaries. Invocation sites by action and ref with their resolution; ActionModel nodes;
// embedded github-script JavaScript; summarised members; resource transfers the summaries model; every operation
// classified by the effect model (actions/effects.ts); rows by provenance. Embedded JavaScript is counted here only:
// the Phase 2-6 sections above (references, boundaries, shell, javascript) skip it and the summary-provenance rows, so
// they stay comparable with Phase 6.
const actions = {
    sites: {}, // action -> ref -> { sites, resolution }
    byResolution: {}, // per external site: summary (match) / opaque (why)
    analysis: {}, // every CALLS_ACTION site: native (local, resolved) / summary / opaque / unresolved local
    actionModels: {}, // ActionModel node name -> variants
    members: { inputs: {}, outputs: {} }, // external input / output identities: with a summary (declared or not) / opaque
    embedded: {
        githubScriptSites: {}, // sites of actions/github-script by resolution
        scripts: 0, // embedded Modules (one per script scalar)
        parsed: 0, // scripts with a Program
        withSyntaxErrors: 0, // scripts with a recovered JS_SYNTAX diagnostic
        fatal: 0, // script Arguments with a parse error (no module)
        astNodes: 0,
        semanticNodes: {},
        interpolationsByPlacement: {},
        wrapperReferences: {}, // ExternalReference of: wrapper (the API client, glob, io), by name
        imports: {},
        calls: {},
        edges: { READS: 0, WRITES: 0, FLOWS_TO: 0 },
        runnerOperations: {},
        crossFlows: {}, // FLOWS_TO into and out of embedded scripts, by the other end (repository JavaScript apart)
    },
    resources: {
        uploads: 0, // WRITES Step -> artifact version
        downloadsByModel: {},
        artifactToFiles: {}, // FLOWS_TO artifact version -> file version, by match evidence
        artifactExternalOrigins: 0, // downloads with no producer in the analysed workflows
        cacheSaves: 0,
        cacheReads: {}, // READS Step -> cache version, by match class
        cacheToFiles: {}, // FLOWS_TO cache version -> file version, by match class
        cacheUnknownOrigins: 0,
        checkouts: {}, // checkout versions by revision / snapshot
        fileVersionsByAssumption: {}, // initial file versions a summary qualifies
        gitConfigWrites: 0,
        gitConfigRemovals: 0,
    },
    effects: { shell: {}, javascript: {}, mayWriteGithubOutput: { shell: 0, javascript: 0 } },
    provenance: { nodes: { summary: 0, native: 0 }, edges: { summary: {}, native: 0 } },
};
// The command ends flow.ts treats as code it does not analyse (its UNANALYSED set), for the effect classification.
const UNANALYSED = new Set([
    "eval",
    "unresolved-script",
    "unparsed-script",
    "external-command",
    "unsupported-language",
    "dynamic-command",
    "unsupported-dialect",
]);
const tally = (m, k) => (m[k ?? "-"] = (m[k ?? "-"] ?? 0) + 1);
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
    // Repository JavaScript files (Phase 6); JavaScript rows of any other file are embedded scripts (Phase 7).
    const jsFiles = new Set();
    for (const n of graph.nodes.values())
        if (n.language === JS && n.layer === "repository" && n.type === "File") jsFiles.add(n.file);
    // A file-less JavaScript row (an ExternalReference, a Global) is embedded unless repository JavaScript refers to it.
    const inFile = (n) => n.language === JS && n.file !== null && !jsFiles.has(n.file);
    const repoRefs = new Set();
    for (const e of graph.edges) if (jsFiles.has(graph.node(e.from).file)) repoRefs.add(e.to);
    const embedded = (n) => inFile(n) || (n.language === JS && n.file === null && !repoRefs.has(n.id));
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
        const sh =
            n.type === "Script" ? shell.inline : n.layer === "repository" && n.language === "bash" ? shell.files : null;
        if (sh) {
            const p = JSON.parse(n.props ?? "{}");
            if (
                graph
                    .out(n.id, "CONTAINS")
                    .some((e) => graph.node(e.to).language === "bash" && graph.node(e.to).layer === "ast")
            )
                sh.parsed++;
            if (p.parseError !== undefined) sh.parseErrors++;
            if (n.type === "Script" ? p.support === "unsupported" : p.dialect === undefined) sh.unsupported++;
            if (p.support === "ambiguous") sh.ambiguous++;
        }
        if (n.layer === "ast" && n.language === "bash") shell.astNodes++;
        if (n.layer === "semantic" && n.language === "bash") tally(shell.semanticNodes, n.type);
        if (n.type === "ShellCommand") tally(shell.commandKinds, JSON.parse(n.props).kind);
        if (n.type === "FileWrite" && n.language === "bash") {
            const t = JSON.parse(n.props).target;
            if (t) tally(shell.runnerFileWrites, graph.node(t).name);
        }
        if (n.type === "Interpolation" && n.language === "bash") shell.interpolations++;
        if (n.type === "ExternalReference" && !embedded(n)) {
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
        if (e.rel === "REFERS_TO" && (embedded(graph.node(e.from)) || e.props?.includes('"source":"summary"')))
            continue;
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
    // Phase 4: bash edges, script calls, cross-language and cross-file flows, YAML origins reaching shell files.
    for (const e of graph.edges) {
        const [a, b] = [graph.node(e.from), graph.node(e.to)];
        if (e.rel in shell.edges && a.language === "bash") shell.edges[e.rel]++;
        if (e.rel === "CALLS_SCRIPT") {
            if (b.type === "UnresolvedReference") tally(shell.scriptCalls.unresolved, JSON.parse(b.props).reason);
            else shell.scriptCalls[JSON.parse(e.props).mode]++;
        }
        if (e.rel !== "FLOWS_TO") continue;
        if (a.language !== b.language && (a.language === "bash" || b.language === "bash"))
            tally(shell.crossLanguageFlows, `${a.language} -> ${b.language}`);
        if (a.language === "bash" && b.language === "bash" && a.file && b.file && a.file !== b.file)
            shell.crossFileShellFlows++;
    }
    const shellFiles = new Set(
        [...graph.nodes.values()].filter((n) => n.layer === "repository" && n.language === "bash").map((n) => n.file)
    );
    const fg = FlowGraph.fromGraph(graph);
    for (const n of graph.nodes.values()) {
        if (n.language !== "github-actions" || !["Input", "EnvVar", "ContextProperty"].includes(n.type)) continue;
        shell.yamlOrigins++;
        if (
            shellFiles.size &&
            fg.trace({ from: [n.id] }).paths.some((p) => p.nodes.some((x) => shellFiles.has(x.file)))
        )
            shell.yamlOriginsIntoShellFiles++;
    }
    const implicitBound = new Set();
    for (const e of graph.edges) {
        if (e.rel !== "FLOWS_TO") continue;
        const p = JSON.parse(e.props);
        flows.total++;
        const [a, b] = [graph.node(e.from), graph.node(e.to)];
        if (a.file && b.file && a.file !== b.file) flows.interFile++;
        if (p.call && b.type === "ExternalReference") flows.externalArguments++;
        else if (p.call && a.type === "ExternalReference") flows.externalOutputs++;
        else if (p.crosses === "action") flows.localInterAction++;
        else if (p.crosses === "workflow") flows.localInterWorkflow++;
        tally(flows.byKind, p.kind);
        tally(flows.byCertainty, p.certainty);
        tally(flows.byCall, p.call);
        tally(flows.byChannel, p.channel);
        tally(flows.byVia, p.via);
        tally(flows.byCrosses, p.crosses);
        if (b.type === "ImplicitInput") implicitBound.add(b.id);
    }
    for (const n of graph.nodes.values()) {
        // Phase 3–5 comparable: YAML and shell process environments (JavaScript ones are in the javascript section).
        if (n.type === "EnvironmentEntry" && n.language !== JS) flowNodes.environmentEntries++;
        if (n.type === "CallOutput" && n.props.includes('"provider":"command"')) flowNodes.commandOutputs++;
        if (n.type === "ImplicitInput") flowNodes.implicitInputs++;
    }
    flowNodes.implicitInputsBound += implicitBound.size;
    // Backward from every sink (a node values flow into and not out of): where do its values come from?
    const f = FlowGraph.fromGraph(graph);
    const hasIn = new Set();
    const hasOut = new Set();
    for (const e of graph.edges)
        if (e.rel === "FLOWS_TO") {
            hasIn.add(e.to);
            hasOut.add(e.from);
        }
    for (const n of graph.nodes.values()) {
        if (!hasIn.has(n.id) || hasOut.has(n.id)) continue;
        tally(traversal.sinks, n.type === "Expression" ? "Expression (field)" : n.type);
        const t0 = performance.now();
        const r = f.trace({ to: [n.id] });
        const ms = performance.now() - t0;
        traversal.traces++;
        traversal.ms += ms;
        traversal.maxMs = Math.max(traversal.maxMs, ms);
        traversal.states += r.states;
        traversal.incomplete += r.incomplete.length;
        for (const p of r.paths) {
            if (p.hops === 0) continue; // nothing flows in
            traversal.paths++;
            if (p.contextDependent) traversal.contextDependentPaths++;
            tally(traversal.endKinds, p.end.kind);
        }
    }
    const props = (id) => JSON.parse(graph.node(id).props ?? "{}");
    const readsOf = new Map();
    for (const e of graph.edges) {
        if (e.rel === "WRITES" && e.props?.includes('"channel":"GITHUB_'))
            tally(runner.recordsByFile, JSON.parse(e.props).channel);
        if (e.rel === "READS" && graph.node(e.to).type === "ResourceVersion")
            readsOf.set(e.from, [...(readsOf.get(e.from) ?? []), e.to]);
    }
    for (const n of graph.nodes.values()) {
        if (n.type === "RunnerResource") {
            const p = JSON.parse(n.props);
            tally(runner.resourcesByKind, p.kind);
            if (p.kind === "file") tally(runner.fileResourcesByBase, p.base);
            if (p.symbolic) tally(runner.symbolicByKind, p.kind);
        } else if (n.type === "ResourceVersion") {
            const p = JSON.parse(n.props);
            tally(runner.versionsByContent, p.content);
            tally(runner.versionsByCertainty, p.certainty);
            if (p.dropped) runner.dropped++;
        } else if (
            (n.type === "FileRead" && n.language === "bash") ||
            (n.type === "ShellCommand" && JSON.parse(n.props).kind === "source")
        ) {
            const vs = readsOf.get(n.id) ?? [];
            if (n.type === "ShellCommand" && !vs.length) continue;
            const res = vs.map((v) => props(props(v).resource));
            tally(
                runner.fileReads,
                !vs.length
                    ? "none"
                    : res.some((r) => r.symbolic)
                      ? "symbolic"
                      : vs.every((v) => props(v).content === "initial")
                        ? "initial"
                        : "written"
            );
        }
    }
    const runtime = new Set();
    for (const e of graph.edges) {
        if (e.rel !== "REFERS_TO" || graph.node(e.from).language !== EXPR || runtime.has(e.from)) continue;
        const p = JSON.parse(e.props);
        if (p.context !== "env" || p.resolution !== "runtime") continue;
        runtime.add(e.from);
        runner.runtimeEnvReferences++;
        if (
            graph.edges.some(
                (x) => x.rel === "FLOWS_TO" && x.to === e.from && graph.node(x.from).type === "ResourceVersion"
            )
        )
            runner.runtimeEnvResolved++;
    }
    // Phase 6: JavaScript (repository files only; embedded scripts are in the actions section).
    for (const n of graph.nodes.values()) {
        if (n.language !== JS || embedded(n)) {
            if (n.type === "Action" && n.props?.includes('"program"'))
                tally(javascript.actions, JSON.parse(n.props).program);
            continue;
        }
        if (n.layer === "repository" && n.type === "File") {
            javascript.files++;
            const p = JSON.parse(n.props ?? "{}");
            if (p.notParsed) javascript.notParsed++;
            else if (graph.out(n.id, "CONTAINS").some((e) => graph.node(e.to).type === "Program")) javascript.parsed++;
            if (graph.out(n.id, "CONTAINS").some((e) => graph.node(e.to).name === "JS_SYNTAX"))
                javascript.filesWithSyntaxErrors++;
        }
        if (n.layer === "ast") javascript.astNodes++;
        if (n.layer === "semantic") tally(javascript.semanticNodes, n.type);
    }
    for (const e of graph.edges) {
        const [a, b] = [graph.node(e.from), graph.node(e.to)];
        if (e.rel === "CALLS_SCRIPT" && JSON.parse(e.props ?? "{}").language === JS)
            tally(
                javascript.nodeInvocations,
                b.type === "UnresolvedReference"
                    ? "unresolved"
                    : graph.out(b.id, "CONTAINS").some((x) => graph.node(x.to).type === "Program")
                      ? "parsed module"
                      : "file not parsed"
            );
        if (embedded(a) || embedded(b)) continue;
        if (a.language !== JS) {
            if (e.rel === "FLOWS_TO" && b.language === JS && !embedded(b))
                tally(javascript.crossLanguageFlows, `${a.language} -> ${JS}`);
            continue;
        }
        if (e.rel === "IMPORTS")
            tally(
                javascript.imports,
                `${b.type}${b.type === "File" || b.type === "Module" ? ` (${JSON.parse(e.props).resolvedFrom ?? "-"})` : ""}`
            );
        if (e.rel === "CALLS") tally(javascript.calls, b.type);
        if (e.rel in javascript.edges) javascript.edges[e.rel]++;
        if (e.rel === "FLOWS_TO" && b.language !== JS && !embedded(b))
            tally(javascript.crossLanguageFlows, `${JS} -> ${b.language}`);
        if ((e.rel === "WRITES" || e.rel === "READS") && (b.type === "ResourceVersion" || b.type === "CallOutput"))
            tally(javascript.runnerOperations, `${e.rel} ${JSON.parse(e.props ?? "{}").channel ?? b.type}`);
    }
    if (jsFiles.size)
        for (const n of graph.nodes.values()) {
            if (n.language !== "github-actions" || !["Input", "EnvVar", "ContextProperty"].includes(n.type)) continue;
            if (fg.trace({ from: [n.id] }).paths.some((p) => p.nodes.some((x) => jsFiles.has(x.file))))
                javascript.yamlOriginsIntoJs++;
        }
    // Phase 7: external action summaries.
    const kindOf = (v) => (v?.type === "ResourceVersion" ? props(props(v.id).resource).kind : null);
    for (const e of graph.edges) {
        const [a, b] = [graph.node(e.from), graph.node(e.to)];
        const p = JSON.parse(e.props ?? "{}");
        if (p.source === "summary") tally(actions.provenance.edges.summary, e.rel);
        else actions.provenance.edges.native++;
        if (e.rel === "CALLS_ACTION") {
            if (b.type !== "ExternalReference") {
                tally(
                    actions.analysis,
                    b.type === "UnresolvedReference" ? "unresolved local" : "native (local, resolved)"
                );
                continue;
            }
            tally(actions.analysis, p.resolution);
            const uses = String(b.name ?? b.value ?? "");
            const at = uses.lastIndexOf("@");
            const [action, ref] = [uses.slice(0, at), uses.slice(at + 1)];
            const res =
                p.resolution === "summary"
                    ? `summary ${p.version} (${p.match})`
                    : String(p.reason ?? "").startsWith("unsupported version")
                      ? "opaque (unsupported version)"
                      : "opaque (no summary)";
            tally(actions.byResolution, res.startsWith("summary") ? `summary (${p.match})` : res);
            const r = ((actions.sites[action] ??= {})[/^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref] ??= {
                sites: 0,
                resolution: res,
            });
            r.sites++;
            if (action.toLowerCase() === "actions/github-script") tally(actions.embedded.githubScriptSites, res);
        }
        const side = (n) => (n.language === JS ? "javascript (repository)" : n.language);
        if (e.rel === "FLOWS_TO" && embedded(a) !== embedded(b))
            tally(actions.embedded.crossFlows, embedded(a) ? `embedded -> ${side(b)}` : `${side(a)} -> embedded`);
        if (embedded(a)) {
            if (e.rel in actions.embedded.edges) actions.embedded.edges[e.rel]++;
            if (e.rel === "IMPORTS") tally(actions.embedded.imports, b.type);
            if (e.rel === "CALLS") tally(actions.embedded.calls, b.type);
            if ((e.rel === "WRITES" || e.rel === "READS") && (b.type === "ResourceVersion" || b.type === "CallOutput"))
                tally(actions.embedded.runnerOperations, `${e.rel} ${p.channel ?? b.type}`);
        }
        const [ka, kb] = [kindOf(a), kindOf(b)];
        if (e.rel === "WRITES" && kb === "artifact") actions.resources.uploads++;
        if (e.rel === "WRITES" && kb === "cache") actions.resources.cacheSaves++;
        if (e.rel === "READS" && kb === "cache" && a.type === "Step")
            tally(actions.resources.cacheReads, p.match ?? "exact");
        if (e.rel === "FLOWS_TO" && ka === "artifact" && kb === "file")
            tally(actions.resources.artifactToFiles, `${p.match ?? "same run, name"}${p.run ? ` (${p.run} run)` : ""}`);
        if (e.rel === "FLOWS_TO" && ka === "cache" && kb === "file")
            tally(actions.resources.cacheToFiles, p.match ?? "exact");
    }
    for (const n of graph.nodes.values()) {
        const p = JSON.parse(n.props ?? "{}");
        if (p.source === "summary") actions.provenance.nodes.summary++;
        else actions.provenance.nodes.native++;
        if (n.type === "ActionModel") tally(actions.actionModels, n.name);
        if (
            n.type === "ExternalReference" &&
            n.language === "github-actions" &&
            (p.kind === "input" || p.kind === "output")
        )
            tally(
                actions.members[`${p.kind}s`],
                p.model ? (p.declared === false ? "summary (not declared)" : "summary") : "opaque"
            );
        if (
            n.type === "Step" &&
            graph.out(n.id, "CALLS_ACTION").some((e) => e.props?.includes('"resolution":"summary"'))
        ) {
            const am = graph.out(n.id, "CALLS_ACTION").map((e) => JSON.parse(e.props).model)[0];
            const action = props(am).action;
            if (/download-artifact$/.test(action)) tally(actions.resources.downloadsByModel, graph.node(am).name);
        }
        if (n.type === "Argument" && p.parseError !== undefined) actions.embedded.fatal++;
        if (n.type === "ResourceVersion") {
            const kind = props(p.resource).kind;
            if (p.origin === "external") actions.resources.artifactExternalOrigins++;
            if (p.origin === "cache-unknown") actions.resources.cacheUnknownOrigins++;
            if (kind === "checkout") tally(actions.resources.checkouts, `${p.revision} / snapshot ${p.snapshot}`);
            if (kind === "file" && p.content === "initial" && p.source === "summary")
                tally(actions.resources.fileVersionsByAssumption, p.assumption);
            // CO4 / CO5: <path>/.git/config receives the token (an Argument flows in, or the default is named); CO6.
            if (kind === "file" && p.rule?.includes("CO4") && p.credentials !== "removed")
                actions.resources.gitConfigWrites++;
            if (p.credentials === "removed") actions.resources.gitConfigRemovals++;
        }
        if (embedded(n)) {
            if (n.type === "Module") {
                actions.embedded.scripts++;
                if (graph.out(n.id, "DERIVED_FROM").some((e) => graph.node(e.to).type === "Program"))
                    actions.embedded.parsed++;
            }
            if (n.layer === "ast") actions.embedded.astNodes++;
            if (n.layer === "semantic") tally(actions.embedded.semanticNodes, n.type);
            if (n.type === "Interpolation") tally(actions.embedded.interpolationsByPlacement, p.placement);
            if (n.type === "ExternalReference" && p.of === "wrapper") tally(actions.embedded.wrapperReferences, n.name);
        }
    }
    // Embedded scripts with recovered syntax errors: JS_SYNTAX diagnostics in a YAML file, one per script position.
    actions.embedded.withSyntaxErrors += new Set(
        [...graph.nodes.values()]
            .filter((n) => n.type === "Diagnostic" && n.name === "JS_SYNTAX" && embedded(n))
            .map((n) => `${n.file}:${n.props}`)
    ).size;
    // Effect model: every shell command and JavaScript operation as the traversal's B12 check classifies it
    // (flow.ts otherWriters; the per-step environment check B4 is left out: no corpus step sets BASH_ENV, ENV or
    // BASH_FUNC_*).
    const parentOf = new Map();
    for (const e of graph.edges)
        if (
            (e.rel === "CONTAINS" || e.rel === "EXECUTES") &&
            ["ShellProcess", "ShellCommand"].includes(graph.node(e.to).type)
        )
            parentOf.set(e.to, e.from);
    const dialect = (id) => {
        for (let x = id; x; x = parentOf.get(x)) {
            const d = props(x).dialect;
            if (d === "bash" || d === "posix") return d;
        }
        return "bash";
    };
    const cls = (eff) =>
        eff.unknown.some((u) => u.scope === "local")
            ? "unknown (local)"
            : eff.unknown.length
              ? "unknown (service)"
              : "known";
    const fnode = (id) => fg.nodes.get(id);
    for (const n of graph.nodes.values()) {
        if (n.type === "ShellCommand" && n.language === "bash") {
            const p = props(n.id);
            const end = fg.commandEnd(fnode(n.id), "");
            const eff = shellEffect({
                name: n.name,
                kind: p.kind,
                dialect: dialect(n.id),
                evaluates: !!p.evaluates,
                program: UNANALYSED.has(end.kind) ? { analysed: false, reason: end.detail } : { analysed: true },
                viaBuiltin: !!p.viaBuiltin,
                environment: null,
            });
            tally(actions.effects.shell, `${p.kind}: ${cls(eff)}`);
            if (mayWrite(eff, "GITHUB_OUTPUT")) actions.effects.mayWriteGithubOutput.shell++;
        }
        if (n.language === JS && ["OpaqueCall", "ChildProcess", "FileWrite", "FileRead"].includes(n.type)) {
            const eff = jsEffect({ type: n.type, props: props(n.id) });
            tally(actions.effects.javascript, `${embedded(n) ? "embedded" : "repository"} ${n.type}: ${cls(eff)}`);
            if (n.type !== "FileWrite" || props(n.id).base !== "runner-file")
                if (mayWrite(eff, "GITHUB_OUTPUT")) actions.effects.mayWriteGithubOutput.javascript++;
        }
    }
    for (const e of graph.edges) {
        const [a, m] = [graph.node(e.from), graph.node(e.to)];
        if (e.rel !== "IMPORTS" || a.language !== JS || m.type === "Module") continue;
        const mp = props(m.id);
        const eff = jsEffect({
            type: "Import",
            props: {
                specifier: mp.specifier ?? m.name,
                resolution: m.type === "ExternalReference" ? "external" : "unresolved",
                reason: mp.reason,
            },
        });
        tally(actions.effects.javascript, `${embedded(a) ? "embedded" : "repository"} Import: ${cls(eff)}`);
        if (mayWrite(eff, "GITHUB_OUTPUT")) actions.effects.mayWriteGithubOutput.javascript++;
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
            flows,
            flowNodes,
            shell,
            runner,
            javascript,
            actions,
            traversal: { ...traversal, ms: Math.round(traversal.ms), maxMs: Math.round(traversal.maxMs * 10) / 10 },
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
