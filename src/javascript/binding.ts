// Local JavaScript actions (Phase 6, Stage 6): what the runner gives the node process of a `runs.using: node*` action,
// bound into the JavaScript graph after the GitHub Actions data flow. Runtime facts: phase6-js-runtime.md (actions/runner
// b48fb9722f7a73c5ccdc6701d795c34c4158d81f, actions/toolkit 01538f29):
//   - J1: node12 / node16 / node20 / node24 all run (on node24, HandlerFactory.cs 58-59); entry = action directory +
//     `main` (NodeScriptActionHandler.cs 116-118), the action directory being $GITHUB_WORKSPACE/<path> for `./path`
//     (ActionManager.cs 699-724; assumed checkout, as Phase 4/5). `pre` is not run for local actions (ActionRunner.cs
//     104-109: warned and skipped): recorded on its EXECUTES edge as `run: false`. `post` runs at job end
//     (ActionRunner.cs 113-137, StepsRunner.cs 71-74; runner-adapter.ts places its operations there).
//     Action -[EXECUTES {key: pre | main | post}]-> the entry Module, or its File (not parsed: too large, syntax error,
//     not JavaScript) or an UnresolvedReference (no such file), never silently nothing.
//   - J2: every declared input and every `with:` key is in the environment as INPUT_<name: spaces -> `_`, upper-cased,
//     hyphens kept> (Handler.cs 175-188; ActionRunner.cs 174-237) and overwrites a same-named step `env:` entry: a
//     declared Input -> the module's EnvironmentEntry INPUT_X {via: INPUT} (definition level: each site's Argument
//     already enters the Input with `call: enter`); an undeclared `with:` key's Argument -> it {via: INPUT, call: enter,
//     site: the Step}; only for a name neither declared nor passed does the step's `env: INPUT_X` reach. A read by
//     computed name (the inlined toolkit of a bundle, getInput(name)) is the module's EnvironmentEntry `@`: every
//     declared input and undeclared `with:` key flows into it, possibly (B16); code the program runs that is not
//     analysed (external imports, child processes) is recorded on the Action (`unanalysed`) for unread inputs.
//   - J3: the env context (workflow / job / step env, GITHUB_ENV) < STATE_* < INPUT_* < GITHUB_* / RUNNER_* runner
//     variables (ActionRunner.cs 239-258, NodeScriptActionHandler.cs 39-52): the calling step's scoped EnvVars (and in a
//     composite action, the action's ImplicitInput env) -> the EnvironmentEntry {via: SCOPES, channel: environment,
//     call: enter, site: the Step}; documented runner variables -> RunnerVariable sources (as Phase 4's bindScripts);
//     GITHUB_ENV versions through the runner layer (runner-adapter.ts EnvReads). process.argv is [node, entry]
//     (NodeScriptActionHandler.cs 127-135): an action's argv[2+] has no inflow (`actionArgv` on the ProcessArgument).
//     Working directory GITHUB_WORKSPACE (NodeScriptActionHandler.cs 120-125): runner-adapter.ts.
// Context sensitivity: modules are shared; every edge here that depends on the invocation carries its site.
import { isBuiltin } from "node:module";
import { posix } from "node:path";
import { isFixedRunnerVariable, runnerVariable, RUNNER_VARIABLES, type Program } from "../bash/semantics.js";
import type { Graph, Loc } from "../graph.js";
import { nodeId } from "../schema.js";
import { YamlView } from "../yaml/view.js";
import type { JsAnalysis } from "./dataflow.js";
import { importClosures, inputVariable } from "./node-models.js";

const locOf = (n: Loc): Loc => ({
    startOffset: n.startOffset,
    endOffset: n.endOffset,
    line: n.line,
    col: n.col,
    endLine: n.endLine,
    endCol: n.endCol,
});
/** `runs.using` values the runner accepts for JavaScript actions (J1: ActionManifestManager.cs 464-484). */
export const isNodeAction = (using: unknown) => typeof using === "string" && /^node(12|16|20|24)$/i.test(using);

/** The entries a JavaScript action declares: key, the YAML scalar, and the repository path (null: leaves it). */
export function actionEntries(g: Graph, action: string) {
    const v = new YamlView(g);
    const doc = g.out(action, "DERIVED_FROM")[0].to;
    const runs = v.get(v.root(doc), "runs")?.value ?? null;
    const dir = posix.dirname(String(g.props(action).path));
    return (["pre", "main", "post"] as const).flatMap((key) => {
        const node = v.get(runs, key)?.value ?? null;
        const text = v.str(node);
        if (node === null || !text) return [];
        const path = posix.normalize(posix.join(dir, text));
        return [{ key, node, path: path === ".." || path.startsWith("../") || path.startsWith("/") ? null : path }];
    });
}

export function bindActions(g: Graph, js: JsAnalysis) {
    const modules = new Map(js.modules.map((m) => [m.file, m.module]));
    const closures = importClosures(js);
    const flowed = new Set<string>();
    const flow = (from: string, to: string, props: Record<string, unknown>) => {
        const k = `${from}\0${to}\0${JSON.stringify(props)}`;
        if (!flowed.has(k)) g.addEdge("FLOWS_TO", from, to, { props: (flowed.add(k), props) });
    };
    const envOf = new Map<string, string[]>(); // module file -> its EnvironmentEntry nodes (not `@`)
    const anyEnv = new Map<string, string>(); // module file -> its `@` entry (a read by computed name or as a whole)
    const children = new Set<string>(); // module files starting child processes (they inherit the environment)
    for (const n of g.nodes.values())
        if (n.type === "EnvironmentEntry" && n.language === "javascript" && n.name !== "@") {
            const a = envOf.get(n.file!);
            if (a) a.push(n.id);
            else envOf.set(n.file!, [n.id]);
        } else if (n.type === "EnvironmentEntry" && n.language === "javascript") anyEnv.set(n.file!, n.id);
        else if (n.type === "ChildProcess" && n.language === "javascript") children.add(n.file!);
    const semantics = new Map(js.modules.map((m) => [m.file, m.semantics]));
    /** Code a process runs that is not analysed and inherits its environment (B16): imports that are neither
     * repository modules, JSON data, Node.js builtins nor modelled packages, and child processes. */
    const unanalysed = (files: string[]) => {
        const out = new Set<string>();
        for (const f of files) {
            for (const s of semantics.get(f)!.imports.values()) {
                if (s.module || g.node(s.target).language === "json") continue;
                if (s.external !== null && (isBuiltin(s.external) || js.models.modules.has(s.external))) continue;
                out.add(s.specifier ?? "a dynamic import");
            }
            if (children.has(f)) out.add(`child processes of ${f}`);
        }
        return [...out].sort();
    };
    const callers = new Map<string, string[]>();
    const ownerOf = new Map<string, string>();
    for (const e of g.edges) {
        if (e.rel === "CALLS_ACTION" && g.node(e.from).type === "Step") {
            const a = callers.get(e.to);
            if (a) a.push(e.from);
            else callers.set(e.to, [e.from]);
        }
        if (e.rel === "HAS_STEP") ownerOf.set(e.to, e.from);
    }

    for (const action of [...g.nodes.values()]) {
        if (action.type !== "Action" || action.language !== "github-actions") continue;
        const using = g.props(action.id).using;
        if (!isNodeAction(using)) continue;
        // ---- entries ----
        const run: string[] = []; // entry files whose process runs (main, post)
        let program = "missing";
        for (const { key, node, path } of actionEntries(g, action.id)) {
            const file = path === null ? undefined : g.nodes.get(nodeId("File", path));
            const target = path !== null && modules.has(path) ? modules.get(path)! : file?.id;
            let to = target;
            if (!to) {
                const reason =
                    path === null
                        ? `${key} path leaves the repository`
                        : `no file ${path} in the repository (or not a JavaScript file Espyal parses)`;
                to = g.addNode({
                    id: nodeId("UnresolvedReference", "github-actions", node, `${action.id}/${key}`),
                    layer: "reference",
                    language: "github-actions",
                    type: "UnresolvedReference",
                    file: g.node(node).file,
                    loc: locOf(g.node(node)),
                    name: g.node(node).value,
                    props: { kind: "entry", reason },
                });
                g.addEdge("DERIVED_FROM", to, node);
            }
            const local = key === "pre";
            g.addEdge("EXECUTES", action.id, to, {
                key,
                props: local ? { run: false, reason: "pre is not run for local actions (J1)" } : undefined,
            });
            if (key === "main") program = modules.has(path ?? "") ? "analysed" : file ? "not-parsed" : "missing";
            if (!local && modules.has(path ?? "")) run.push(path!);
        }
        g.nodes.get(action.id)!.props = JSON.stringify({ ...g.props(action.id), program });
        if (!run.length) continue;

        // ---- inputs (J2), definition level ----
        const files = [...new Set(run.flatMap((f) => closures.get(f) ?? []))];
        const entries = files.flatMap((f) => envOf.get(f) ?? []);
        const declared = new Map<string, string>(); // INPUT_ name -> Input
        for (const e of g.out(action.id, "DECLARES"))
            if (g.node(e.to).type === "Input" && g.node(e.to).name !== null)
                declared.set(inputVariable(g.node(e.to).name!), e.to);
        for (const ee of entries) {
            const input = declared.get(g.node(ee).name!);
            if (input) flow(input, ee, { kind: "value", certainty: "definite", via: "INPUT", channel: "environment" });
        }
        // B16: a read by computed name (`process.env[\`INPUT_${…}\`]` in a bundled toolkit, getInput(name)) or of the
        // whole environment may read any input.
        const dynamic = files.flatMap((f) => (anyEnv.has(f) ? [anyEnv.get(f)!] : []));
        for (const ee of dynamic)
            for (const input of declared.values())
                flow(input, ee, { kind: "value", certainty: "possible", via: "INPUT", channel: "environment" });
        const gaps = unanalysed(files);
        if (gaps.length) g.nodes.get(action.id)!.props = JSON.stringify({ ...g.props(action.id), unanalysed: gaps });
        // J3: no user arguments.
        for (const f of files)
            for (const n of g.nodes.values())
                if (n.type === "ProcessArgument" && n.file === f && n.language === "javascript")
                    n.props = JSON.stringify({ ...g.props(n.id), actionArgv: true });

        // ---- each calling step: undeclared `with:` keys, the step's environment, runner variables ----
        for (const step of callers.get(action.id) ?? []) bindStep(step, entries, dynamic, declared);
    }
    // Phase 7: a step running an actions/github-script script (github-script.ts) gives its process the step's
    // environment and its `with:` keys as INPUT_ variables (R3; the summary declares no Input nodes), as a local
    // JavaScript action's caller does (J2, J3: the same runner code, NodeScriptActionHandler.cs).
    const fileOf = new Map(js.modules.map((m) => [m.module, m.file]));
    for (const e of g.edges) {
        if (e.rel !== "EXECUTES" || e.key !== "script" || g.node(e.to).type !== "Module") continue;
        const files = closures.get(fileOf.get(e.to)!) ?? [];
        const dynamic = files.flatMap((f) => (anyEnv.has(f) ? [anyEnv.get(f)!] : []));
        const p = JSON.parse(e.props!);
        const provenance = { source: p.source, model: p.model, rule: ["R3", "GS12"] };
        bindStep(
            e.from,
            files.flatMap((f) => envOf.get(f) ?? []),
            dynamic,
            new Map(),
            provenance
        );
    }

    /** A calling step's undeclared `with:` keys (J2), environment and runner variables (J3) into the entries its
     * process reads; `provenance`: of a process an action summary runs (github-script). */
    function bindStep(
        step: string,
        entries: string[],
        dynamic: string[],
        declared: ReadonlyMap<string, string>,
        provenance: Record<string, unknown> = {}
    ) {
        const passed = new Map<string, string>(); // INPUT_ name -> Argument
        for (const e of g.out(step, "DECLARES"))
            if (g.node(e.to).type === "Argument" && g.props(e.to).kind === "with")
                passed.set(inputVariable(g.node(e.to).name!), e.to);
        const vars = new Map<string, string>();
        for (const e of g.edges)
            if (e.rel === "SCOPES" && e.to === step && g.node(e.from).type === "EnvVar" && g.node(e.from).name)
                vars.set(g.node(e.from).name!, e.from);
        const owner = g.node(ownerOf.get(step)!);
        if (owner.type === "Action")
            for (const e of g.out(owner.id, "DECLARES")) {
                const d = g.node(e.to);
                if (d.type === "ImplicitInput" && g.props(d.id).context === "env" && !vars.has(d.name!))
                    vars.set(d.name!, d.id);
            }
        const site = { call: "enter", site: step };
        for (const ee of dynamic)
            for (const [name, arg] of passed)
                if (!declared.has(name))
                    flow(arg, ee, {
                        kind: "value",
                        certainty: "possible",
                        via: "INPUT",
                        channel: "environment",
                        ...site,
                        ...provenance,
                    });
        for (const ee of entries) {
            const name = g.node(ee).name!;
            if (declared.has(name)) continue;
            const arg = passed.get(name);
            if (arg) {
                flow(arg, ee, {
                    kind: "value",
                    certainty: "definite",
                    via: "INPUT",
                    channel: "environment",
                    ...site,
                    ...provenance,
                });
                continue;
            }
            const sources: [string, string][] = [];
            if (RUNNER_VARIABLES.has(name)) {
                const rv = runnerVariable(name);
                if (!g.nodes.has(rv.id)) g.addNode(rv);
                sources.push([rv.id, "RUNNER"]);
            }
            const decl = vars.get(name);
            if (decl && !isFixedRunnerVariable(name)) sources.push([decl, "SCOPES"]);
            for (const [from, via] of sources)
                flow(from, ee, {
                    kind: "value",
                    certainty: sources.length > 1 ? "possible" : "definite",
                    via,
                    channel: "environment",
                    ...site,
                    ...provenance,
                });
        }
    }
}

/** The environment names a JavaScript action's processes read (its main and post entries' closures), for the implicit
 * env inputs of a composite action that calls it: null when `action` is not a JavaScript action Espyal analyses. */
export function actionEnvironment(
    g: Graph,
    action: string,
    programs: ReadonlyMap<string, Program> | undefined
): string[] | null {
    if (!programs || !isNodeAction(g.props(action).using)) return null;
    const names = actionEntries(g, action)
        .filter((e) => e.key !== "pre" && e.path !== null)
        .flatMap((e) => Object.keys(programs.get(e.path!)?.env ?? {}));
    return [...new Set(names)].sort();
}
