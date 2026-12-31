// GitHub Actions semantic layer: a pass over the generic YAML graph (through YamlView) that adds what workflows and
// action metadata files declare, the `${{ }}` expressions they contain (parsed by the expression frontend), what each
// expression reference resolves to under GitHub's context-availability rules, and how local invocations bind arguments
// to inputs and callee outputs to caller-visible outputs. Every semantic node has a DERIVED_FROM edge to the AST node it
// was read from and copies that node's location. These are declared semantics, not runtime behaviour: scripts stay
// opaque, nothing is evaluated, nothing outside the repository is fetched.
import { posix } from "node:path";
import { locator, type Graph, type Loc } from "../graph.js";
import { nodeId, type EdgeRow, type NodeRow } from "../schema.js";
import { YamlView } from "../yaml/view.js";
import { actionEnvironment, isNodeAction } from "../javascript/binding.js";
import { inputVariable } from "../javascript/node-models.js";
import { resolveAction, sources } from "../actions/registry.js";
import type { ActionModel, ActionResolution } from "../actions/types.js";
import type { Repo } from "../tools/types.js";
import {
    isFixedRunnerVariable,
    shellAnalysis,
    type CommandLimits,
    type Program,
    type ShellAnalysis,
    type ShellRoot,
} from "../bash/semantics.js";
import { ingestShell, LANGUAGE as BASH, mask, placement, shellDiagnostic, type Dialect } from "../bash/frontend.js";
import {
    align,
    EXPR_LANGUAGE,
    FIELD_FUNCTION_NAMES,
    mapSpan,
    parseExpression,
    render,
    scan,
    type Precision,
    type Reference,
    type Seg,
} from "./expressions.js";
import { isImplicit, split, walkSchema, type Field, type Path } from "./schema.js";

export const LANGUAGE = "github-actions";

export const isWorkflowPath = (p: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
export const isActionPath = (p: string) => /(^|\/)action\.ya?ml$/.test(p);

export type GhaFile = { path: string; text: string; documents: string[]; errorDocs: Set<number> };

/** Who provides a context's values. repository: declared in the repository's YAML; caller: passed by whoever invokes
 * the workflow or action (a caller workflow, a dispatching user, a calling step); external: configured outside the
 * repository's files (secrets, configuration variables); github / runner: supplied by the platform at run time. */
export const PROVIDER: Record<string, string> = {
    github: "github",
    runner: "runner",
    job: "runner",
    strategy: "github",
    matrix: "repository",
    env: "repository",
    vars: "external",
    secrets: "external",
    inputs: "caller",
    steps: "repository",
    needs: "repository",
    jobs: "repository",
};

type Env = Record<string, string>; // name -> EnvVar id (env names are case-sensitive)
type Lower<T> = Map<string, T>; // lower-cased name -> T (other context keys are case-insensitive)
type Callee =
    | { kind: "local"; def: Definition }
    | { kind: "external"; ref: string; id: string; summary?: Summary }
    | { kind: "unresolved" | "dynamic" };
/** An action summary applied to an external ref: its ActionModel node and the resolution that selected it. */
type Summary = { id: string; model: ActionModel; res: Extract<ActionResolution, { resolution: "summary" }> };
type StepInfo = {
    id: string;
    sid: string | null;
    index: number;
    run: boolean;
    script: { id: string; scalar: string } | null; // the run command and its YAML scalar
    callee: Callee | null;
    env: Env;
    outer: Env;
};
type JobInfo = {
    id: string;
    needs: string[];
    outputs: Lower<string>;
    callee: Callee | null;
    steps: StepInfo[];
    env: Env;
    matrix: { vars: Lower<string[]>; dynamic: boolean };
};
type Interface = {
    id: string;
    doc: string;
    root: string;
    inputs: Lower<string[]>; // every input (a workflow's workflow_dispatch and workflow_call inputs)
    callInputs: Lower<string>; // the inputs a caller binds
    secrets: Lower<string>; // workflow_call secrets
    outputs: Lower<string>; // workflow_call outputs, or the action's outputs
};
type Workflow = Interface & {
    kind: "workflow";
    jobs: Lower<JobInfo>;
    callable: boolean;
    otherTriggers: boolean;
    env: Env;
};
type Action = Interface & { kind: "action"; steps: StepInfo[] };
type Definition = Workflow | Action;
/** Where an expression is evaluated: its definition, and its job and step when it has them; `depth` is its path length. */
type Scope = { def: Definition; job?: JobInfo; step?: StepInfo; depth: number };

type FlowOpts = { certainty?: string; crosses?: string; conditional?: boolean; via?: string };

/** Nodes whose value can flow into an expression reference. Platform and external identities (synthetic) are
 * sources only; Context nodes only for the platform and external contexts (`toJSON(github)`), never env / inputs /
 * steps / needs / jobs / matrix, whose Context stands for an aggregate or an unknown member. */
const VALUE_TYPES = new Set([
    "EnvVar",
    "Input",
    "Output",
    "CallOutput",
    "MatrixVariable",
    "Secret",
    "Variable",
    "ContextProperty",
    "ImplicitInput",
]);

/** Builds the GitHub Actions semantics of `files` into `g`; returns the shell analyses of the inline scripts, then of
 * the parsed shell files `shell.roots` (analysed together: scripts run and source them). `shell.programs`: programs of
 * other languages commands may run (JavaScript process summaries, by repository path). */
export function githubActions(
    g: Graph,
    files: GhaFile[],
    shell: {
        roots: ShellRoot[];
        paths: Iterable<string>;
        programs?: ReadonlyMap<string, Program>;
        commands?: { repo: Repo; limits?: CommandLimits };
    } = {
        roots: [],
        paths: [],
    }
): ShellAnalysis[] {
    const isValueSource = (id: string) => {
        const n = g.node(id);
        return (
            VALUE_TYPES.has(n.type) ||
            (n.type === "Context" && ["github", "runner", "external"].includes(g.props(id).provider as string))
        );
    };
    const v = new YamlView(g);
    const locs = new Map(files.map((f) => [f.path, locator(f.text)]));
    const texts = new Map(files.map((f) => [f.path, f.text]));

    // A semantic node read from the AST node `from`, at that node's location. `owner` (the semantic node it belongs
    // to, plus its position there) is part of the id: through YAML aliases, two owners, or two positions of one owner,
    // can read the same AST node and must not share a node.
    const sem = (
        type: string,
        from: string,
        owner: string,
        extra: { name?: string | null; value?: string | null; props?: Record<string, unknown> } = {},
        layer: "semantic" | "reference" = "semantic"
    ) => {
        const a = g.node(from);
        const id = g.addNode({
            id: nodeId(type, LANGUAGE, from, owner),
            layer,
            language: LANGUAGE,
            type,
            file: a.file,
            loc: locOf(a),
            ...extra,
        });
        g.addEdge("DERIVED_FROM", id, from);
        return id;
    };
    const diagnose = (
        language: string,
        file: string,
        key: string,
        loc: Loc,
        code: string,
        message: string,
        severity = "warning"
    ) => {
        const id = g.addNode({
            id: nodeId("Diagnostic", language, file, ...(key ? [key] : []), code), // Phase 1 ids when key is ""
            layer: "diagnostic",
            language,
            type: "Diagnostic",
            file,
            loc,
            name: code,
            value: message,
            props: { severity, document: 0 },
        });
        g.addEdge("CONTAINS", nodeId("File", file), id);
    };

    // Semantic nodes and scopes by their YAML path in a definition's document, for expression ownership and scoping.
    const key = (doc: string, path: Path) => `${doc}\0${JSON.stringify(path)}`;
    const owners = new Map<string, string>();
    const scopes = new Map<string, Scope>();
    const reg = (doc: string, path: Path, id: string) => owners.set(key(doc, path), id);
    const workflows = new Map<string, Workflow>(); // path -> Workflow
    const actions = new Map<string, Action>(); // directory ('' for the root) -> Action
    const defs: Definition[] = [];
    const calls: { from: Definition; to: Definition; edge: EdgeRow; site: string }[] = [];
    const callOutputs = new Map<string, string>(); // site \0 lower-cased output name -> CallOutput
    const siteUses = new Map<string, string>(); // site -> the AST node of its `uses` value
    const siteScopes = new Map<string, Scope>(); // invocation site (Step / Job with uses) -> where it is evaluated
    const inheritSites = new Set<string>(); // jobs that call a reusable workflow with `secrets: inherit`
    const summarised = new Map<string, Summary>(); // external ref (ExternalReference id) -> its applied summary
    // Implicit inputs: values a definition receives from its caller without a declared input (a composite action's
    // caller environment and matrix; a reusable workflow's inherited secrets). def id \0 context \0 name -> node.
    const implicits = new Map<string, { def: Definition; context: string; name: string; id: string }>();
    const scripts: StepInfo[] = []; // run steps in creation order, for pass 4b
    const shellRoots: ShellRoot[] = []; // pass 4b's ASTs, for shell analysis
    const composite = new Map<string, { def: Definition; env: Env }>(); // composite action Script -> action, step env

    // 1. One Workflow / Action node per file, so references between files resolve whatever the file order.
    for (const f of files) {
        const workflow = isWorkflowPath(f.path);
        if (!workflow && !isActionPath(f.path)) continue;
        const docId = f.documents[0];
        if (!docId) continue;
        const docLoc = locOf(g.node(docId));
        if (f.errorDocs.has(0)) {
            diagnose(
                LANGUAGE,
                f.path,
                "",
                docLoc,
                "SEMANTIC_SKIPPED",
                "Document has YAML errors; GitHub Actions semantics not generated"
            );
            continue;
        }
        const root = v.root(docId);
        if (!v.isMap(root)) {
            diagnose(LANGUAGE, f.path, "", docLoc, "SEMANTIC_SKIPPED", "Document root is not a mapping");
            continue;
        }
        const name = v.str(v.get(root, "name")?.value ?? null);
        const kind = workflow ? "Workflow" : "Action";
        const id = sem(kind, docId, "", {
            name: name ?? f.path,
            props: { path: f.path, multiDocument: f.documents.length > 1 ? true : undefined },
        });
        const common: Interface = {
            id,
            doc: docId,
            root,
            inputs: new Map(),
            callInputs: new Map(),
            secrets: new Map(),
            outputs: new Map(),
        };
        const def: Definition = workflow
            ? { kind: "workflow", ...common, jobs: new Map(), callable: false, otherTriggers: false, env: {} }
            : { kind: "action", ...common, steps: [] };
        if (def.kind === "workflow") workflows.set(f.path, def);
        else actions.set(posix.dirname(f.path) === "." ? "" : posix.dirname(f.path), def);
        defs.push(def);
        reg(docId, [], id);
        scopes.set(key(docId, []), { def, depth: 0 });
    }

    // 2. Interfaces (inputs, secrets, outputs, defaults) of every definition, before any invocation binds to them.
    for (const d of defs) {
        if (d.kind === "workflow") workflowInterface(d);
        else actionInterface(d);
    }
    // 3. Contents: jobs, steps, invocations and their bindings.
    for (const d of defs) if (d.kind === "workflow") workflowBody(d);
    for (const d of defs) if (d.kind === "action") actionBody(d);
    // 4. Expressions, and what their references resolve to.
    for (const d of defs) expressions(d);
    // 4a. Value transfers of applied summaries, between the input and output identities that exist.
    summaryTransfers();
    // 4b. Inline shell scripts: parsed, with their `${{ }}` expressions as interpolations into the command text.
    shellScripts();
    // 4c. Their shell semantics; a composite action's script reads, for each name it does not define, the calling step's
    // environment: an implicit input, created before pass 5 binds implicit inputs at every call site.
    const analyses = shellAnalysis(g, [...shellRoots, ...shell.roots], shell.paths, shell.programs, shell.commands);
    for (const a of analyses) {
        const c = composite.get(a.owner);
        if (c)
            for (const r of a.free)
                if (!isFixedRunnerVariable(r.name) && !Object.hasOwn(c.env, r.name)) implicit(c.def, "env", r.name);
    }
    // Phase 6: likewise for an inner step calling a local JavaScript action, per name its process reads (J3), except
    // the INPUT_ names its inputs and `with:` keys set (J2: they overwrite the environment).
    for (const d of defs) {
        if (d.kind !== "action") continue;
        for (const s of d.steps) {
            // Phase 7: an inner github-script step's parsed script (keyed by its scalar), per name it reads (R3: its
            // `with:` keys are INPUT_ variables, not the caller's).
            const embedded = s.callee?.kind === "external" ? s.callee.summary?.model.embedded : undefined;
            if (embedded) {
                const step = g.out(s.id, "DERIVED_FROM")[0].to;
                const args = v.entries(v.get(step, "with")?.value ?? null);
                const scalar = args.findLast((x) => x.key?.toLowerCase() === embedded.input)?.value ?? "";
                const set = new Set(args.flatMap((x) => (x.key === null ? [] : [inputVariable(x.key)])));
                for (const name of Object.keys(shell.programs?.get(scalar)?.env ?? {}))
                    if (!isFixedRunnerVariable(name) && !Object.hasOwn(s.env, name) && !set.has(name))
                        implicit(d, "env", name);
            }
            if (s.callee?.kind !== "local") continue;
            const set = new Set(
                [...s.callee.def.callInputs.values(), ...g.out(s.id, "DECLARES").map((e) => e.to)]
                    .filter((id) => ["Input", "Argument"].includes(g.node(id).type) && g.node(id).name !== null)
                    .map((id) => inputVariable(g.node(id).name!))
            );
            for (const name of actionEnvironment(g, s.callee.def.id, shell.programs) ?? [])
                if (!isFixedRunnerVariable(name) && !Object.hasOwn(s.env, name) && !set.has(name))
                    implicit(d, "env", name);
        }
    }
    // 5. Implicit inputs (caller environment, matrix, inherited secrets) bound at each local invocation site.
    implicitBindings();
    // 6. Invocation cycles (a definition that reaches itself through local uses).
    cycles();
    return analyses;

    function workflowInterface(wf: Workflow) {
        // Triggers: `on: push`, `on: [push, pull_request]` or `on: { push: {...}, ... }`.
        const on = v.get(wf.root, "on")?.value ?? null;
        const triggers: [string | null, string, string | null][] = v.isMap(on)
            ? v.entries(on).map((e) => [e.key, e.pair, e.value])
            : v.isSeq(on)
              ? v.items(on).map((i) => [v.str(i), i, null])
              : v.isScalar(on)
                ? [[v.str(on), on, null]]
                : [];
        triggers.forEach(([event, from, body], i) => {
            const t = sem("Trigger", from, `${wf.id}/${i}`, { name: event });
            g.addEdge("HAS_TRIGGER", wf.id, t, { idx: i });
            if (v.isMap(on) && event !== null) reg(wf.doc, ["on", event], t);
            if (event === "workflow_call") wf.callable = true;
            else wf.otherTriggers = true;
            if (event !== "workflow_call" && event !== "workflow_dispatch") return;
            const base = ["on", event];
            const props = { kind: "input", trigger: event };
            const inputs = inputDecls(t, v.get(body, "inputs")?.value ?? null, wf.doc, [...base, "inputs"], props);
            for (const [n, id] of Object.entries(inputs)) {
                push(wf.inputs, n, id);
                if (event === "workflow_call") wf.callInputs.set(n.toLowerCase(), id);
            }
            if (event !== "workflow_call") return;
            const secrets = declare(t, "Input", v.get(body, "secrets")?.value ?? null, wf.doc, [...base, "secrets"], {
                kind: "secret",
                trigger: event,
            });
            for (const [n, id] of Object.entries(secrets)) wf.secrets.set(n.toLowerCase(), id);
            const outputs = declare(t, "Output", v.get(body, "outputs")?.value ?? null, wf.doc, [...base, "outputs"], {
                trigger: event,
            });
            for (const [n, id] of Object.entries(outputs)) wf.outputs.set(n.toLowerCase(), id);
        });
    }

    function actionInterface(act: Action) {
        const inputs = inputDecls(act.id, v.get(act.root, "inputs")?.value ?? null, act.doc, ["inputs"], {
            kind: "input",
        });
        for (const [n, id] of Object.entries(inputs)) {
            push(act.inputs, n, id);
            act.callInputs.set(n.toLowerCase(), id);
        }
        const outputs = declare(act.id, "Output", v.get(act.root, "outputs")?.value ?? null, act.doc, ["outputs"]);
        for (const [n, id] of Object.entries(outputs)) act.outputs.set(n.toLowerCase(), id);
    }

    function workflowBody(wf: Workflow) {
        const root = wf.root;
        wf.env = declare(wf.id, "EnvVar", v.get(root, "env")?.value ?? null, wf.doc, ["env"]);
        const wfPerms = permissions(wf.id, root);

        const jobs = v.entries(v.get(root, "jobs")?.value ?? null);
        const jobIds = new Map<string, string>();
        const jobNodes = jobs.map((j, i) => {
            const isReusable = !!v.get(j.value, "uses");
            const id = sem("Job", j.pair, wf.id, {
                name: j.key,
                props: {
                    kind: isReusable ? "reusable-workflow" : "steps",
                    name: v.str(v.get(j.value, "name")?.value ?? null),
                },
            });
            g.addEdge("HAS_JOB", wf.id, id, { idx: i });
            if (j.key !== null) jobIds.set(j.key, id);
            return [id, j] as const;
        });
        for (const [job, j] of jobNodes) {
            const path: Path = ["jobs", j.key ?? ""];
            const info: JobInfo = {
                id: job,
                needs: [],
                outputs: new Map(),
                callee: null,
                steps: [],
                env: {},
                matrix: { vars: new Map(), dynamic: false },
            };
            if (j.key !== null) wf.jobs.set(j.key.toLowerCase(), info);
            reg(wf.doc, path, job);
            scopes.set(key(wf.doc, path), { def: wf, job: info, depth: path.length });

            const needs = v.get(j.value, "needs")?.value ?? null;
            const needed = v.isSeq(needs) ? v.items(needs) : v.isScalar(needs) ? [needs] : [];
            needed.forEach((n, i) => {
                const name = v.str(n);
                if (name !== null) info.needs.push(name.toLowerCase());
                const target =
                    (name !== null && jobIds.get(name)) ||
                    unresolved(n, `${job}/${i}`, "job", name, "no job with this id in the workflow");
                g.addEdge("DEPENDS_ON", job, target, { key: name ?? undefined, idx: i });
            });
            condition(job, j.value, wf.doc, path);
            const outputs = declare(job, "Output", v.get(j.value, "outputs")?.value ?? null, wf.doc, [
                ...path,
                "outputs",
            ]);
            for (const [n, id] of Object.entries(outputs)) info.outputs.set(n.toLowerCase(), id);
            const jobEnv = declare(job, "EnvVar", v.get(j.value, "env")?.value ?? null, wf.doc, [...path, "env"]);
            info.env = { ...wf.env, ...jobEnv };
            for (const decl of Object.values(info.env)) g.addEdge("SCOPES", decl, job);
            // A job without its own `permissions` gets the workflow's.
            if (!permissions(job, j.value).length) for (const p of wfPerms) g.addEdge("SCOPES", p, job);
            matrix(info, j.value, wf.doc, path);
            const uses = v.get(j.value, "uses");
            if (uses) {
                siteScopes.set(job, { def: wf, job: info, depth: path.length });
                info.callee = invoke(job, uses.value, "workflow", wf);
                bind(job, j.value, uses.value, info.callee, "workflow", wf.doc, path);
            }
            info.steps = steps(
                job,
                v.get(j.value, "steps")?.value ?? null,
                info.env,
                wf,
                info,
                [...path, "steps"],
                [
                    [j.value, "job"],
                    [root, "workflow"],
                ],
                runnerOsOf(v, v.get(j.value, "runs-on")?.value ?? null)
            );
        }
    }

    function actionBody(act: Action) {
        const runs = v.get(act.root, "runs")?.value ?? null;
        const using = v.str(v.get(runs, "using")?.value ?? null);
        const n = g.nodes.get(act.id)!;
        n.props = JSON.stringify({ ...g.props(act.id), using: using ?? undefined });
        if (using === "composite")
            act.steps = steps(act.id, v.get(runs, "steps")?.value ?? null, {}, act, undefined, ["runs", "steps"]);
    }

    function steps(
        owner: string,
        seq: string | null,
        env: Env,
        def: Definition,
        job: JobInfo | undefined,
        base: Path,
        runDefaults: [string | null, string][] = [],
        os: RunnerOs = "unix"
    ): StepInfo[] {
        let prev: string | null = null;
        return v.items(seq).map((s, i) => {
            const path = [...base, i];
            const uses = v.get(s, "uses");
            const run = v.get(s, "run");
            const sid = v.str(v.get(s, "id")?.value ?? null);
            const step = sem("Step", s, `${owner}/${i}`, {
                name: v.str(v.get(s, "name")?.value ?? null) ?? sid,
                props: { index: i, id: sid, kind: uses ? "action" : run ? "run" : "unknown" },
            });
            g.addEdge("HAS_STEP", owner, step, { idx: i });
            if (prev) g.addEdge("PRECEDES", prev, step);
            prev = step;
            reg(def.doc, path, step);
            condition(step, s, def.doc, path);
            const own = declare(step, "EnvVar", v.get(s, "env")?.value ?? null, def.doc, [...path, "env"]);
            const scoped = { ...env, ...own };
            for (const decl of Object.values(scoped)) g.addEdge("SCOPES", decl, step);
            const info: StepInfo = {
                id: step,
                sid: sid?.toLowerCase() ?? null,
                index: i,
                run: !uses && !!run,
                script: null,
                callee: null,
                env: scoped,
                outer: env,
            };
            scopes.set(key(def.doc, path), { def, job, step: info, depth: path.length });
            if (uses) {
                siteScopes.set(step, { def, job, step: info, depth: path.length });
                info.callee = invoke(step, uses.value, "action", def);
                bind(step, s, uses.value, info.callee, "action", def.doc, path);
            }
            if (run?.value && v.isScalar(run.value)) {
                // The command is opaque: only its `${{ }}` expressions are analysed (HAS_EXPRESSION from the Script).
                // Shell and working directory: the step's own, else `defaults.run` of the job, else of the workflow.
                const setting = (name: string) => {
                    const own = v.str(v.get(s, name)?.value ?? null);
                    if (own !== null) return [own, "step"];
                    for (const [m, from] of runDefaults) {
                        const d = v.str(
                            v.get(v.get(v.get(m, "defaults")?.value ?? null, "run")?.value ?? null, name)?.value ?? null
                        );
                        if (d !== null) return [d, from];
                    }
                    return [null, undefined];
                };
                const [shell, shellFrom] = setting("shell");
                const [workingDirectory, workingDirectoryFrom] = setting("working-directory");
                const script = sem("Script", run.value, step, {
                    props: {
                        shell,
                        shellFrom,
                        ...effectiveShell(shell ?? null, def.kind === "action", os),
                        workingDirectory,
                        workingDirectoryFrom,
                        opaque: true,
                    },
                });
                g.addEdge("EXECUTES", step, script);
                reg(def.doc, [...path, "run"], script);
                info.script = { id: script, scalar: run.value };
                scripts.push(info);
                if (def.kind === "action") composite.set(script, { def, env: info.env });
            }
            return info;
        });
    }

    /** One node per entry of a mapping (inputs, outputs, env), DECLARES from `owner`. Returns name -> node id. */
    function declare(
        owner: string,
        type: string,
        map: string | null,
        doc: string,
        base: Path,
        props: Record<string, unknown> = {}
    ) {
        const out: Record<string, string> = {};
        v.entries(map).forEach((e, i) => {
            const id = sem(type, e.pair, `${owner}/${type}/${JSON.stringify(props)}/${i}`, { name: e.key, props });
            g.addEdge("DECLARES", owner, id, { key: e.key ?? undefined, idx: i });
            if (e.key === null) return;
            out[e.key] = id; // a duplicate key: the last one wins, as in GitHub's loader
            reg(doc, [...base, e.key], id);
        });
        return out;
    }

    /** Input declarations, each with its `default` as a DefaultValue (HAS_DEFAULT). */
    function inputDecls(owner: string, map: string | null, doc: string, base: Path, props: Record<string, unknown>) {
        const out = declare(owner, "Input", map, doc, base, props);
        for (const e of v.entries(map)) {
            const d = v.get(e.value, "default");
            if (e.key === null || !d?.value || out[e.key] === undefined) continue;
            const input = out[e.key];
            const dv = sem("DefaultValue", d.value, input, { value: v.str(d.value) });
            g.addEdge("HAS_DEFAULT", input, dv);
            reg(doc, [...base, e.key, "default"], dv);
        }
        return out;
    }

    /** `permissions: read-all | write-all | {}` or a scope -> level map. */
    function permissions(owner: string, map: string | null): string[] {
        const p = v.get(map, "permissions")?.value ?? null;
        let ids: string[] = [];
        if (v.isScalar(p)) ids = [sem("Permission", p, owner, { name: "*", value: v.str(p) })];
        else if (v.isMap(p)) {
            const entries = v.entries(p);
            ids = entries.length
                ? entries.map((e) => sem("Permission", e.pair, owner, { name: e.key, value: v.str(e.value) }))
                : [sem("Permission", p, owner, { name: "*", value: "none" })];
        }
        ids.forEach((id, i) => g.addEdge("HAS_PERMISSION", owner, id, { idx: i }));
        return ids;
    }

    function condition(owner: string, map: string | null, doc: string, path: Path) {
        const c = v.get(map, "if")?.value ?? null;
        if (!c) return;
        const id = sem("Condition", c, owner, { value: v.str(c) });
        g.addEdge("HAS_CONDITION", owner, id);
        reg(doc, [...path, "if"], id);
    }

    /** `strategy.matrix` variables: one MatrixVariable per top-level key and per new key an `include` entry adds. */
    function matrix(job: JobInfo, jobMap: string | null, doc: string, path: Path) {
        const strategy = v.get(jobMap, "strategy")?.value ?? null;
        if (!strategy) return;
        const m = v.get(strategy, "matrix")?.value ?? null;
        if (!v.isMap(strategy) || (m && !v.isMap(m))) {
            job.matrix.dynamic = true; // `strategy: ${{ }}` or `matrix: ${{ fromJSON(...) }}`
            return;
        }
        const base = [...path, "strategy", "matrix"];
        const entries = v.entries(m);
        const add = (e: { key: string | null; pair: string }, owner: string, p: Path, source: string) => {
            if (e.key === null) return;
            const id = sem("MatrixVariable", e.pair, owner, { name: e.key, props: { source } });
            g.addEdge("DECLARES", job.id, id, { key: e.key });
            push(job.matrix.vars, e.key, id);
            reg(doc, p, id);
        };
        entries.forEach((e, i) => {
            if (e.key === "exclude") return;
            if (e.key !== "include") return add(e, `${job.id}/matrix/${i}`, [...base, e.key ?? ""], "matrix");
            if (!v.isSeq(e.value)) job.matrix.dynamic = true;
            v.items(e.value).forEach((item, k) => {
                if (!v.isMap(item)) return void (job.matrix.dynamic = true);
                for (const x of v.entries(item))
                    if (!entries.some((t) => t.key === x.key))
                        add(x, `${job.id}/include/${k}/${x.key}`, [...base, "include", k, x.key ?? ""], "include");
                    else if (x.key !== null) {
                        // An include value of an existing variable is one more value of that variable.
                        const [existing] = job.matrix.vars.get(x.key.toLowerCase()) ?? [];
                        if (existing) reg(doc, [...base, "include", k, x.key], existing);
                    }
            });
        });
    }

    /** A `uses:` site: a local action / workflow in this repository, an external one, or an unresolved reference. */
    function invoke(site: string, usesNode: string | null, kind: "action" | "workflow", from: Definition): Callee {
        const ref = v.str(usesNode);
        const rel = kind === "action" ? "CALLS_ACTION" : "CALLS_WORKFLOW";
        const at = usesNode ?? site;
        siteUses.set(site, at);
        let target: string;
        let callee: Callee = { kind: "unresolved" };
        if (ref === null || !ref.trim()) target = unresolved(at, site, kind, ref, "empty or non-scalar uses");
        else if (ref.includes("${{")) {
            target = unresolved(at, site, kind, ref, "dynamic (expression in uses)");
            callee = { kind: "dynamic" };
        } else if (ref.startsWith("./")) {
            const p = posix.normalize(ref.slice(2)).replace(/\/$/, "");
            const local = p === "." ? "" : p;
            const outside = local === ".." || local.startsWith("../");
            const def = outside ? undefined : kind === "workflow" ? workflows.get(local) : actions.get(local);
            if (def) {
                target = def.id;
                callee = { kind: "local", def };
            } else if (outside) target = unresolved(at, site, kind, ref, "path leaves the repository");
            else if (kind === "workflow") target = unresolved(at, site, kind, ref, `no workflow at ${local}`);
            else target = unresolved(at, site, kind, ref, `no action.yml or action.yaml in ${local || "."}`);
        } else if (kind === "action" && ref.startsWith("docker://")) {
            target = external("docker", ref);
            callee = { kind: "external", ref, id: target };
        } else if (/^[^/@\s]+\/[^@\s]+@\S+$/.test(ref)) {
            target = external(kind, ref);
            callee = {
                kind: "external",
                ref,
                id: target,
                summary: kind === "action" ? summary(target, ref) : undefined,
            };
        } else target = unresolved(at, site, kind, ref, "not a recognised uses reference");
        g.addEdge(rel, site, target, { key: ref ?? undefined, props: callProps(kind, callee) });
        if (callee.kind === "local") calls.push({ from, to: callee.def, edge: g.edges[g.edges.length - 1], site });
        return callee;
    }

    /**
     * The invocation-specific bindings of one `uses:` site. Each `with:` (and, for a reusable workflow, `secrets:`)
     * entry is an Argument DECLARED by the site; BINDS_INPUT ties it to the callee's Input, or a callee default to an
     * input the site does not pass; each callee Output gets a site-owned CallOutput (BINDS_OUTPUT). Every binding edge
     * carries the site in `props.site`, so invocations of one definition never share a binding.
     */
    function bind(
        site: string,
        siteMap: string | null,
        usesNode: string | null,
        callee: Callee,
        kind: "action" | "workflow",
        doc: string,
        path: Path
    ) {
        const args: [string, string, string][] = []; // [name, Argument id, kind]
        const argsOf = (field: "with" | "secrets", argKind: string) =>
            v.entries(v.get(siteMap, field)?.value ?? null).forEach((e, i) => {
                if (e.key === null) return;
                const a = sem("Argument", e.pair, `${site}/${field}/${i}`, { name: e.key, props: { kind: argKind } });
                g.addEdge("DECLARES", site, a, { key: e.key, idx: i });
                reg(doc, [...path, field, e.key], a);
                args.push([e.key, a, argKind]);
            });
        argsOf("with", "with");
        let inherit: string | null = null;
        if (kind === "workflow") {
            const s = v.get(siteMap, "secrets")?.value ?? null;
            if (v.isScalar(s) && v.str(s) === "inherit") {
                // Every secret of the caller: an abstract set, bound to each secret the callee declares.
                inherit = sem("Argument", s, `${site}/secrets`, { name: "inherit", props: { kind: "inherit" } });
                inheritSites.add(site);
                g.addEdge("DECLARES", site, inherit, { key: "secrets" });
                reg(doc, [...path, "secrets"], inherit);
            } else argsOf("secrets", "secret");
        }
        if (callee.kind === "external")
            for (const [name, a] of args)
                g.addEdge("BINDS_INPUT", a, externalMember(callee, "input", name), { key: name, props: { site } });
        if (callee.kind !== "local") return;
        const def = callee.def;
        const notCallable = def.kind === "workflow" && !def.callable;
        const passed = new Set<string>();
        for (const [name, a, argKind] of args) {
            const secret = argKind === "secret";
            passed.add(`${secret ? "s" : "i"}:${name.toLowerCase()}`);
            const target =
                (secret ? def.secrets : def.callInputs).get(name.toLowerCase()) ??
                unresolved(
                    a,
                    site,
                    secret ? "secret" : "input",
                    name,
                    notCallable
                        ? "the workflow has no workflow_call trigger"
                        : `the callee declares no ${secret ? "secret" : "input"} ${name}`
                );
            g.addEdge("BINDS_INPUT", a, target, { key: name, props: { site } });
        }
        for (const [name, input] of def.callInputs) {
            if (passed.has(`i:${name}`)) continue;
            const [d] = g.out(input, "HAS_DEFAULT");
            if (d) g.addEdge("BINDS_INPUT", d.to, input, { key: g.node(input).name!, props: { site, default: true } });
        }
        if (inherit)
            for (const secret of def.secrets.values())
                g.addEdge("BINDS_INPUT", inherit, secret, {
                    key: g.node(secret).name!,
                    props: { site, inherited: true },
                });
        for (const [name, out] of def.outputs) {
            const display = g.node(out).name ?? name;
            const co = sem("CallOutput", usesNode ?? site, `${site}/out/${name}`, {
                name: display,
                props: { provider: "callee" },
            });
            g.addEdge("DECLARES", site, co, { key: display });
            g.addEdge("BINDS_OUTPUT", out, co, { key: display, props: { site } });
            callOutputs.set(`${site}\0${name}`, co);
        }
    }

    /** CALLS_ACTION props of an external action: whether a summary applies (which model, version and match), or why
     * a modelled action stays opaque (an unsupported version). Local and unresolved targets: none. */
    function callProps(kind: "action" | "workflow", callee: Callee) {
        if (kind !== "action" || callee.kind !== "external") return undefined;
        const s = callee.summary;
        if (s) return { resolution: "summary", model: s.id, version: s.res.version, match: s.res.match };
        const r = resolveAction(callee.ref);
        return { resolution: "opaque", reason: r.resolution === "opaque" && r.known ? r.reason : undefined };
    }

    /** The summary `ref` resolves to, if any: one ActionModel node per (model, version), referred to by the ref's
     * ExternalReference. Every row it adds carries the summary's provenance (source, model, rule). */
    function summary(target: string, ref: string): Summary | undefined {
        const known = summarised.get(target);
        if (known) return known;
        const res = resolveAction(ref);
        if (res.resolution !== "summary") return undefined;
        const m = res.model;
        const id = nodeId("ActionModel", LANGUAGE, m.action, m.version);
        if (!g.nodes.has(id))
            g.addNode({
                id,
                layer: "synthetic",
                language: LANGUAGE,
                type: "ActionModel",
                file: null,
                name: `${m.action}@${m.version}`,
                props: {
                    action: m.action,
                    version: m.version,
                    provenance: m.provenance,
                    manifest: m.manifest,
                    revisions: m.revisions,
                    tags: m.tags,
                    major: m.major,
                    sources: sources(m).map((x) => ({ id: x.id, cite: x.cite })),
                    limitations: m.limitations,
                    unknown: m.unknown.map((u) => `${u.what} (${u.rules.join(", ")})`),
                    source: "summary",
                    model: id,
                    rule: ["RV1"],
                },
            });
        const props = { resolution: "summary", match: res.match, certainty: res.certainty, mutable: res.mutable };
        g.addEdge("REFERS_TO", target, id, { props: { ...props, source: "summary", model: id, rule: res.rules } });
        const s = { id, model: m, res };
        summarised.set(target, s);
        return s;
    }

    /** FLOWS_TO input -> output for each transfer of each applied summary whose two identities exist (an input some
     * site passes, an output some expression reads). Definition level: the sited BINDS_INPUT / BINDS_OUTPUT edges keep
     * invocations apart in the traversal. A major tag of a once-verified model makes every transfer possible. */
    function summaryTransfers() {
        for (const [ref, s] of summarised)
            for (const t of s.model.transfers) {
                const from = nodeId("ExternalReference", LANGUAGE, ref, "input", t.from.toLowerCase());
                const to = nodeId("ExternalReference", LANGUAGE, ref, "output", t.to.toLowerCase());
                if (!g.nodes.has(from) || !g.nodes.has(to)) continue;
                const certainty = s.res.certainty === "possible" ? "possible" : t.certainty;
                g.addEdge("FLOWS_TO", from, to, {
                    key: t.to,
                    props: { kind: t.kind, certainty, via: "summary", source: "summary", model: s.id, rule: t.rules },
                });
            }
    }

    /** A site's output of an external callee, created when referenced: its identity, not its value. */
    function externalOutput(site: string, callee: { ref: string; id: string }, name: string) {
        const k = `${site}\0${name.toLowerCase()}`;
        const known = callOutputs.get(k);
        if (known) return known;
        const co = sem("CallOutput", siteUses.get(site)!, `${site}/out/${name.toLowerCase()}`, {
            name,
            props: { provider: "external" },
        });
        g.addEdge("DECLARES", site, co, { key: name });
        g.addEdge("BINDS_OUTPUT", externalMember(callee, "output", name), co, { key: name, props: { site } });
        callOutputs.set(k, co);
        return co;
    }

    function external(kind: string, ref: string) {
        const id = nodeId("ExternalReference", LANGUAGE, kind, ref);
        // Shared by every site that uses the same ref: it stands for the definition, never for an invocation.
        if (!g.nodes.has(id))
            g.addNode({
                id,
                layer: "reference",
                language: LANGUAGE,
                type: "ExternalReference",
                file: null,
                name: ref,
                props: { kind },
            });
        return id;
    }

    /** An input or output of an external action / workflow, by name: an identity DECLARED by its ExternalReference. */
    function externalMember(
        callee: { ref: string; id: string; summary?: Summary },
        member: "input" | "output",
        name: string
    ) {
        const id = nodeId("ExternalReference", LANGUAGE, callee.id, member, name.toLowerCase());
        if (!g.nodes.has(id)) {
            g.addNode({
                id,
                layer: "reference",
                language: LANGUAGE,
                type: "ExternalReference",
                file: null,
                name,
                props: {
                    kind: member,
                    of: callee.ref,
                    ...(callee.summary && documented(callee.summary, member, name)),
                },
            });
            g.addEdge("DECLARES", callee.id, id, { key: name });
        }
        return id;
    }

    /** What a summary says about an input or output of its action (inputs and outputs match case-insensitively, as
     * the runner's do): the model, its role or value semantics and the rules. A name the model does not declare: an
     * undeclared input is passed with a warning (R4); an undeclared output is written only by code the summary does
     * not model (a github-script script, GS7), if at all. */
    function documented(s: Summary, member: "input" | "output", name: string) {
        const lower = name.toLowerCase();
        if (member === "input") {
            const i = s.model.inputs.find((x) => x.name.toLowerCase() === lower);
            return i
                ? {
                      model: s.id,
                      role: i.role,
                      does: i.does,
                      default: i.default,
                      fallback: i.fallback,
                      possible: i.possible,
                      rule: i.rules,
                      // D5: a default is the manifest's (action.yml), whatever rules the behaviour cites.
                      manifest: i.rules.length && i.default === undefined ? undefined : s.model.manifest,
                  }
                : { model: s.id, declared: false, rule: ["R4"] };
        }
        const o = s.model.outputs.find((x) => x.name.toLowerCase() === lower);
        return o
            ? {
                  model: s.id,
                  value: o.value,
                  does: o.does,
                  possible: o.possible,
                  rule: o.rules,
                  manifest: o.rules.length ? undefined : s.model.manifest,
              }
            : { model: s.id, declared: false, value: "unknown", rule: s.model.embedded ? ["GS7"] : [] };
    }

    function unresolved(from: string, site: string, kind: string, ref: string | null, reason: string) {
        return sem("UnresolvedReference", from, site, { name: ref, props: { kind, reason } }, "reference");
    }

    // Synthetic declarations: one per context, per platform-provided property path, per secret / variable name. Each
    // member is DECLARED by its Context.
    function synthetic(type: string, name: string, props: Record<string, unknown>, context?: string) {
        const id = nodeId(type, LANGUAGE, name);
        if (!g.nodes.has(id)) {
            g.addNode({ id, layer: "synthetic", language: LANGUAGE, type, file: null, name, props });
            if (context) g.addEdge("DECLARES", contextNode(context), id, { key: name });
        }
        return id;
    }
    function contextNode(c: string) {
        return synthetic("Context", c, { provider: PROVIDER[c] });
    }

    // 4. Expressions in every scalar of the definition, found and checked against GitHub's schema.
    function expressions(def: Definition) {
        const file = g.node(def.doc).file!;
        const text = texts.get(file)!;
        const loc = locs.get(file)!;
        const complete = walkSchema(v, def.root, def.kind, (scalar, path, field, isKey) => {
            const n = g.node(scalar);
            if (n.value === null) return;
            const implicit = !isKey && isImplicit(field.def);
            if (!implicit && !n.value.includes("${{")) return;
            const value = n.value;
            const raw = text.slice(n.startOffset!, n.endOffset!);
            const m = align(value, raw);
            const spans: { s: number; e: number; inner: [number, number]; form: string }[] = [];
            if (implicit && !value.includes("${{")) {
                const t = value.trim();
                if (!t) return;
                const s = value.indexOf(t);
                spans.push({ s, e: s + t.length, inner: [s, s + t.length], form: "implicit" });
            } else
                for (const f of scan(value)) {
                    const e = f.end < 0 ? value.length : f.end;
                    const inner: [number, number] = [f.start + 3, f.end < 0 ? value.length : f.end - 2];
                    spans.push({ s: f.start, e, inner, form: f.end < 0 ? "unclosed" : "explicit" });
                }
            const sc = scopeOf(def.doc, path);
            const owner = ownerOf(def.doc, path);
            const allowed = split(field);
            spans.forEach((sp, i) => {
                const mapped = mapSpan(value, raw, m, sp.s, sp.e);
                const precision: Precision = mapped?.precision ?? "scalar";
                const xloc = mapped ? loc(n.startOffset! + mapped.start, n.startOffset! + mapped.end) : locOf(n);
                const inner = value.slice(sp.inner[0], sp.inner[1]);
                const id = g.addNode({
                    id: nodeId("Expression", LANGUAGE, scalar, JSON.stringify(path), i),
                    layer: "semantic",
                    language: LANGUAGE,
                    type: "Expression",
                    file,
                    loc: xloc,
                    value: inner.trim(),
                    props: {
                        raw: mapped ? raw.slice(mapped.start, mapped.end) : undefined,
                        form: sp.form,
                        precision,
                        field: field.def,
                        path: renderPath(path),
                        key: isKey || undefined,
                        // Literal text around it in the same scalar: GitHub joins the parts with format().
                        embedded: value.trim() !== value.slice(sp.s, sp.e).trim() || undefined,
                    },
                });
                g.addEdge("DERIVED_FROM", id, scalar);
                g.addEdge("HAS_EXPRESSION", owner, id, { key: field.def, idx: i });
                const fail = (code: string, message: string, at = xloc) => {
                    diagnose(EXPR_LANGUAGE, file, id, at, code, message, "error");
                    g.nodes.get(id)!.props = JSON.stringify({ ...g.props(id), error: message });
                };
                if (sp.form === "unclosed")
                    return fail("EXPRESSION_NOT_CLOSED", "The expression is not closed: no }} after ${{");
                // Locations of AST nodes: through the same alignment, or the expression's own when it has none.
                const at = (a: number, b: number): Loc => {
                    if (precision === "scalar") return xloc;
                    const r = mapSpan(value, raw, m, sp.inner[0] + a, sp.inner[0] + b);
                    return r ? loc(n.startOffset! + r.start, n.startOffset! + r.end) : xloc;
                };
                const parsed = parseExpression(g, id, file, inner, at);
                if (parsed.error) {
                    const o = parsed.error.offset;
                    const p = o === null || precision === "scalar" ? null : m[sp.inner[0] + o];
                    return fail(
                        "EXPRESSION_SYNTAX",
                        parsed.error.message,
                        p === null || p === undefined || p < 0 ? xloc : loc(n.startOffset! + p, n.startOffset! + p)
                    );
                }
                g.addEdge("CONTAINS", id, parsed.root!);
                g.addEdge("SON", scalar, parsed.root!, { key: "expression", idx: i });
                if (!field.context.length)
                    fail("EXPRESSION_NOT_ALLOWED", `A template expression is not allowed at ${renderPath(path)}`);
                for (const fn of parsed.functions)
                    if (
                        FIELD_FUNCTION_NAMES.has(fn.name.toLowerCase()) &&
                        !allowed.functions.has(fn.name.toLowerCase())
                    )
                        diagnose(
                            EXPR_LANGUAGE,
                            file,
                            fn.node,
                            locOf(g.node(fn.node)),
                            "FUNCTION_NOT_AVAILABLE",
                            `${fn.name}() is not available in ${field.def}`,
                            "error"
                        );
                for (const r of parsed.references) resolve(r, sc, field, allowed.contexts, path, id);
            });
        });
        if (!complete)
            diagnose(LANGUAGE, file, "", locOf(g.node(def.doc)), "EXPANSION_LIMIT", "Too many YAML nodes to analyse");
    }

    // 4b. Parse each inline script whose effective shell is bash or POSIX sh, under its `run:` scalar, with every
    // `${{ }}` masked by a same-length placeholder; each placeholder becomes an Interpolation the expression flows into.
    function shellScripts() {
        for (const s of scripts) {
            const { id, scalar } = s.script!;
            const p = g.props(id);
            const n = g.node(scalar);
            const file = n.file!;
            if (p.support !== "bash" && p.support !== "posix") {
                shellDiagnostic(
                    g,
                    file,
                    id,
                    locOf(n),
                    "SHELL_UNSUPPORTED",
                    `Script not parsed: ${p.shellReason}`,
                    "info"
                );
                continue;
            }
            if (n.value === null) continue;
            const value = n.value;
            const raw = texts.get(file)!.slice(n.startOffset!, n.endOffset!);
            const m = align(value, raw);
            const loc = locs.get(file)!;
            const map = (a: number, b: number) => {
                const r = mapSpan(value, raw, m, a, b);
                return r
                    ? { loc: loc(n.startOffset! + r.start, n.startOffset! + r.end), precision: r.precision }
                    : { loc: locOf(n), precision: "scalar" as Precision };
            };
            // As in expressions(): an unclosed `${{` runs to the end of the value.
            const spans = scan(value).map((f) => ({ start: f.start, end: f.end < 0 ? value.length : f.end }));
            const r = ingestShell(g, {
                file,
                text: mask(value, spans),
                dialect: p.support as Dialect,
                rootKey: id,
                owner: id,
                parent: { id: scalar, key: "script", idx: -1 },
                map,
            });
            if (!r.root) continue;
            shellRoots.push({ owner: id, file, result: r });
            const exprs = new Map(g.out(id, "HAS_EXPRESSION").map((e) => [e.idx, e.to]));
            spans.forEach((sp, i) => {
                const expr = exprs.get(i);
                const at = expr && placement(r.nodes, sp.start, sp.end);
                if (!at) return;
                const ph = map(sp.start, sp.end);
                const ip = g.addNode({
                    id: nodeId("Interpolation", BASH, at.node.id, expr),
                    layer: "semantic",
                    language: BASH,
                    type: "Interpolation",
                    file,
                    loc: locOf(g.node(at.node.id)),
                    props: {
                        expression: expr,
                        quoting: at.quoting,
                        context: at.context,
                        breakout: at.breakout,
                        // The placeholder's own location (the `${{ }}` text), within the node it is derived from.
                        placeholder: ph.precision === "scalar" ? undefined : [ph.loc.startOffset, ph.loc.endOffset],
                        placeholderPrecision: ph.precision === "exact" ? undefined : ph.precision,
                        precision: g.props(at.node.id).precision,
                    },
                });
                g.addEdge("DERIVED_FROM", ip, at.node.id);
                // As in dataflow(): a failed expression is not evaluated, so nothing flows.
                if (g.props(expr).error === undefined)
                    g.addEdge("FLOWS_TO", expr, ip, {
                        props: {
                            kind: "interpolate",
                            certainty: "definite",
                            via: "INTERPOLATES",
                            channel: "command-text",
                        },
                    });
            });
        }
    }

    function scopeOf(doc: string, path: Path): Scope {
        for (let i = path.length; i >= 0; i--) {
            const s = scopes.get(key(doc, path.slice(0, i)));
            if (s) return s;
        }
        throw new Error("espyal: no scope");
    }
    function ownerOf(doc: string, path: Path): string {
        for (let i = path.length; i >= 0; i--) {
            const s = owners.get(key(doc, path.slice(0, i)));
            if (s) return s;
        }
        throw new Error("espyal: no owner");
    }

    /**
     * Resolve one context reference in its scope. Every reference gets at least one REFERS_TO edge; `props.resolution`
     * says how it resolved: exact (one declaration), multiple (several candidates), dynamic (a runtime-computed index or
     * a caller-supplied value; the known prefix is the target), external (a secret, variable or external callee output:
     * only its identity is known), runtime (may be set by an opaque command through GITHUB_ENV / GITHUB_OUTPUT; the
     * closest known entity is the target), unresolved (target: an UnresolvedReference) or invalid (the context, or the
     * named declaration, is not visible here; target: the Context, never the inaccessible declaration).
     */
    function resolve(ref: Reference, sc: Scope, field: Field, contexts: Set<string>, path: Path, expr: string) {
        const c = ref.context;
        const segs = ref.segs;
        let k = 0;
        /** The value of `src` reaches the reference: FLOWS_TO src -> reference, and the expression READS src. */
        const flowFrom = (src: string, f: FlowOpts & { resolution?: string; member?: string } = {}) => {
            g.addEdge("FLOWS_TO", src, ref.node, {
                props: {
                    kind: f.member ? "member" : "value",
                    certainty: f.certainty ?? (f.conditional ? "conditional" : "definite"),
                    via: f.via ?? "REFERS_TO",
                    crosses: f.crosses,
                    member: f.member,
                },
            });
            g.addEdge("READS", expr, src, { key: ref.path, props: { access: ref.node, resolution: f.resolution } });
        };
        /** REFERS_TO the target; and, unless `f` is false, the value flow its resolution warrants (see flowFrom). */
        const emit = (
            target: string,
            resolution: string,
            extra: Record<string, unknown> = {},
            f: FlowOpts | false = {}
        ) => {
            g.addEdge("REFERS_TO", ref.node, target, {
                key: ref.path,
                idx: k++,
                props: { resolution, context: c, ...extra },
            });
            if (f === false || !isValueSource(target)) return;
            const member = extra.member as string | undefined;
            if (resolution === "exact" || resolution === "external") flowFrom(target, { ...f, member, resolution });
            else if (resolution === "multiple") flowFrom(target, { ...f, certainty: "possible", member, resolution });
            else if (resolution === "dynamic" && g.node(target).type === "ContextProperty")
                // Only a known prefix: some part of it, chosen at run time.
                flowFrom(target, {
                    ...f,
                    certainty: "possible",
                    member: (extra.unresolved as string) ?? "?",
                    resolution,
                });
        };
        const missing = (reason: string) =>
            emit(
                sem(
                    "UnresolvedReference",
                    ref.node,
                    `ref/${k}`,
                    { name: ref.path, props: { kind: c, reason } },
                    "reference"
                ),
                "unresolved",
                { reason }
            );
        const rest = (n: number) => (segs.length > n ? render("", segs.slice(n)).replace(/^\./, "") : undefined);
        const [s0] = segs;
        if (!contexts.has(c))
            return emit(contextNode(c), "invalid", {
                reason: `the ${c} context is not available at ${renderPath(path)} (${field.def})`,
            });
        if (!s0) return emit(contextNode(c), "exact");
        if (s0.kind === "dynamic") return emit(contextNode(c), "dynamic", { unresolved: rest(0) });
        const rel = path.slice(sc.depth);
        // Job and action outputs are evaluated after every step has run.
        const afterSteps = !sc.step && rel[0] === "outputs" && (!!sc.job || sc.def.kind === "action");
        const name = s0.kind === "static" ? s0.name : null; // null: `*`

        switch (c) {
            case "github":
            case "runner":
            case "job":
            case "strategy": {
                const dyn = segs.findIndex((s) => s.kind === "dynamic");
                const known = dyn < 0 ? segs : segs.slice(0, dyn);
                const target = synthetic("ContextProperty", render(c, known), { context: c, provider: PROVIDER[c] }, c);
                return dyn < 0 ? emit(target, "exact") : emit(target, "dynamic", { unresolved: rest(dyn) });
            }
            case "vars":
            case "secrets": {
                if (name === null) return emit(contextNode(c), "multiple", { member: rest(0) });
                const member = rest(1);
                if (c === "vars")
                    return emit(synthetic("Variable", name.toUpperCase(), { provider: "external" }, c), "external", {
                        member,
                    });
                const token = name.toUpperCase() === "GITHUB_TOKEN";
                const secret = () =>
                    synthetic("Secret", name.toUpperCase(), { provider: token ? "github" : "external" }, c);
                const decl = sc.def.secrets.get(name.toLowerCase());
                if (decl && sc.def.kind === "workflow" && sc.def.otherTriggers) {
                    // Passed by a caller under workflow_call, a repository secret under the other triggers.
                    emit(decl, "multiple", { member });
                    return emit(secret(), "multiple", { member });
                }
                if (decl) return emit(decl, "exact", { member });
                if (token || sc.def.kind !== "workflow" || !sc.def.callable)
                    return emit(secret(), token ? "exact" : "external", { member });
                // A reusable workflow sees an undeclared secret only when its caller passes `secrets: inherit` (an
                // implicit input bound at those sites); a repository secret only when another event triggers it.
                const both = sc.def.otherTriggers;
                emit(secret(), "external", { member }, both ? { certainty: "possible" } : false);
                return flowFrom(implicit(sc.def, "secrets", name.toUpperCase()), {
                    certainty: both ? "possible" : undefined,
                    member,
                    via: "implicit",
                    resolution: "external",
                });
            }
            case "inputs": {
                const found =
                    name === null ? [...sc.def.inputs.values()].flat() : (sc.def.inputs.get(name.toLowerCase()) ?? []);
                if (!found.length)
                    return name === null
                        ? emit(contextNode(c), "exact")
                        : missing(`no input ${name} is declared by this ${sc.def.kind}`);
                for (const d of found)
                    emit(d, found.length > 1 || name === null ? "multiple" : "exact", { member: rest(1) });
                return;
            }
            case "env": {
                if (name === null) return emit(contextNode(c), "dynamic", { unresolved: rest(0) });
                // A step's own `env` values see the job's and workflow's variables, not the step's.
                const visible = sc.step
                    ? rel[0] === "env"
                        ? sc.step.outer
                        : sc.step.env
                    : (sc.job?.env ?? (sc.def.kind === "workflow" ? sc.def.env : {}));
                if (Object.hasOwn(visible, name)) return emit(visible[name], "exact", { member: rest(1) });
                if (sc.def.kind === "action") {
                    emit(contextNode(c), "dynamic", {
                        unresolved: rest(0),
                        reason: "not declared in the action; the calling step's environment applies",
                    });
                    // The calling step's variable, bound per invocation site.
                    return flowFrom(implicit(sc.def, "env", name), {
                        member: rest(1),
                        via: "implicit",
                        resolution: "dynamic",
                    });
                }
                const earlier = sc.step ? sc.step.index > 0 : afterSteps && !!sc.job?.steps.length;
                if (earlier)
                    return emit(contextNode(c), "runtime", {
                        unresolved: rest(0),
                        reason: "not declared; an earlier step may set it through GITHUB_ENV (opaque command)",
                    });
                return missing(`no environment variable ${name} is declared in scope`);
            }
            case "steps": {
                const list = sc.job?.steps ?? (sc.def.kind === "action" ? sc.def.steps : []);
                const visible = afterSteps ? list : list.filter((s) => sc.step && s.index < sc.step.index);
                if (name === null) {
                    const hits = visible.filter((s) => s.sid !== null);
                    if (!hits.length) return missing("no step with an id has run at this point");
                    for (const s of hits) stepMember(s, segs.slice(1), "multiple");
                    return;
                }
                const s = visible.find((x) => x.sid === name.toLowerCase());
                if (s) return stepMember(s, segs.slice(1), "exact");
                if (list.some((x) => x.sid === name.toLowerCase()))
                    return emit(contextNode(c), "invalid", { reason: `step ${name} has not run at this point` });
                return missing(`no step with id ${name} in this ${sc.job ? "job" : "action"}`);
            }
            case "needs":
            case "jobs": {
                if (sc.def.kind !== "workflow") return missing(`no ${c} context in an action`);
                const wf = sc.def;
                const names = c === "needs" ? (sc.job?.needs ?? []) : [...wf.jobs.keys()];
                if (name === null) {
                    const hits = names.map((x) => wf.jobs.get(x)).filter((x): x is JobInfo => !!x);
                    if (!hits.length) return missing(`no job is visible through ${c}`);
                    for (const j of hits) jobMember(j, segs.slice(1), "multiple");
                    return;
                }
                const j = names.includes(name.toLowerCase()) ? wf.jobs.get(name.toLowerCase()) : undefined;
                if (j) return jobMember(j, segs.slice(1), "exact");
                if (wf.jobs.has(name.toLowerCase()))
                    return emit(contextNode(c), "invalid", {
                        reason: `job ${name} is not a direct dependency (needs) of this job`,
                    });
                return missing(`no job ${name} in this workflow`);
            }
            case "matrix": {
                if (!sc.job) {
                    emit(contextNode(c), "dynamic", { unresolved: rest(0), reason: "the calling job's matrix" });
                    if (sc.def.kind === "action" && name !== null)
                        flowFrom(implicit(sc.def, "matrix", name.toLowerCase()), {
                            member: rest(1),
                            via: "implicit",
                            resolution: "dynamic",
                        });
                    return;
                }
                const vars = sc.job.matrix.vars;
                const found = name === null ? [...vars.values()].flat() : (vars.get(name.toLowerCase()) ?? []);
                if (found.length) {
                    for (const d of found)
                        emit(d, found.length > 1 || name === null ? "multiple" : "exact", { member: rest(1) });
                    return;
                }
                if (sc.job.matrix.dynamic)
                    return emit(contextNode(c), "dynamic", {
                        unresolved: rest(0),
                        reason: "the matrix is computed by an expression",
                    });
                return missing(`no matrix variable ${name ?? "*"} in this job`);
            }
        }
        return missing(`unknown context ${c}`);

        function stepMember(s: StepInfo, more: Seg[], resolution: string) {
            const [m0, m1] = more;
            const f = { crosses: "step", conditional: g.out(s.id, "HAS_CONDITION").length > 0 };
            if (!m0) return emit(s.id, resolution);
            if (m0.kind !== "static") return emit(s.id, "dynamic", { unresolved: render("", more).slice(1) });
            const member = m0.name.toLowerCase();
            if (member === "outcome" || member === "conclusion") return emit(s.id, resolution, { member });
            if (member !== "outputs") return missing(`a step has no property ${m0.name}`);
            if (!m1) return emit(s.id, resolution, { member });
            if (m1.kind !== "static") return emit(s.id, "dynamic", { unresolved: render("", more).slice(1) });
            return callOutput(s.id, s.callee, s.run ? s : null, m1.name, more, resolution, f);
        }
        function jobMember(j: JobInfo, more: Seg[], resolution: string) {
            const [m0, m1] = more;
            const f = { crosses: "job", conditional: g.out(j.id, "HAS_CONDITION").length > 0 };
            if (!m0) return emit(j.id, resolution);
            if (m0.kind !== "static") return emit(j.id, "dynamic", { unresolved: render("", more).slice(1) });
            const member = m0.name.toLowerCase();
            if (member === "result") return emit(j.id, resolution, { member });
            if (member !== "outputs") return missing(`a job has no property ${m0.name}`);
            if (!m1) return emit(j.id, resolution, { member });
            if (m1.kind !== "static") return emit(j.id, "dynamic", { unresolved: render("", more).slice(1) });
            if (!j.callee) {
                const o = j.outputs.get(m1.name.toLowerCase());
                return o ? emit(o, resolution, {}, f) : missing(`the job declares no output ${m1.name}`);
            }
            return callOutput(j.id, j.callee, null, m1.name, more, resolution, f);
        }
        function callOutput(
            site: string,
            callee: Callee | null,
            run: StepInfo | null,
            out: string,
            more: Seg[],
            resolution: string,
            f: FlowOpts
        ) {
            const member = more.length > 2 ? render("", more.slice(2)).slice(1) : undefined;
            if (run) {
                emit(site, "runtime", {
                    unresolved: `outputs.${out}`,
                    reason: "set by an opaque command through GITHUB_OUTPUT",
                });
                // The output's value: an opaque node the command may write; nothing flows into it.
                if (run.script) flowFrom(commandOutput(run, out), { ...f, member, resolution: "runtime" });
                return;
            }
            if (!callee || callee.kind === "unresolved") return missing("the callee could not be resolved");
            if (callee.kind === "dynamic")
                return emit(site, "dynamic", {
                    unresolved: `outputs.${out}`,
                    reason: "the callee is chosen by an expression",
                });
            if (callee.kind === "external") return emit(externalOutput(site, callee, out), "external", { member }, f);
            const co = callOutputs.get(`${site}\0${out.toLowerCase()}`);
            if (co) return emit(co, resolution, { member }, f);
            // J4 (phase6-js-runtime.md; FileCommandManager.cs 328-351 sets any output without a manifest check): a
            // JavaScript action's undeclared outputs are readable; written, if at all, by its program.
            if (callee.kind === "local" && callee.def.kind === "action" && isNodeAction(g.props(callee.def.id).using))
                return emit(undeclaredOutput(site, out), resolution, { member }, f);
            return missing(`the callee declares no output ${out}`);
        }
    }

    /** An output a JavaScript action does not declare, at one site (bind()'s id scheme, so the runner layer finds it). */
    function undeclaredOutput(site: string, name: string) {
        const k = `${site}\0${name.toLowerCase()}`;
        const known = callOutputs.get(k);
        if (known) return known;
        const co = sem("CallOutput", siteUses.get(site) ?? site, `${site}/out/${name.toLowerCase()}`, {
            name,
            props: { provider: "callee", declared: false },
        });
        g.addEdge("DECLARES", site, co, { key: name });
        callOutputs.set(k, co);
        return co;
    }

    /** An output of a run step: written, if at all, by the opaque command (GITHUB_OUTPUT). Created when referenced. */
    function commandOutput(s: StepInfo, name: string) {
        const k = `${s.id}\0${name.toLowerCase()}`;
        const known = callOutputs.get(k);
        if (known) return known;
        const co = sem("CallOutput", s.script!.scalar, `${s.id}/out/${name.toLowerCase()}`, {
            name,
            props: { provider: "command", opaque: true },
        });
        g.addEdge("DECLARES", s.id, co, { key: name });
        // May write: no flow from the command (or its inputs) into the value is claimed.
        g.addEdge("WRITES", s.script!.id, co, {
            key: name,
            props: { certainty: "possible", channel: "GITHUB_OUTPUT" },
        });
        callOutputs.set(k, co);
        return co;
    }

    /** A value `def` receives from whoever invokes it, under `context.name`; bound at each site by implicitBindings. */
    function implicit(def: Definition, context: string, name: string) {
        const k = `${def.id}\0${context}\0${name}`;
        const known = implicits.get(k);
        if (known) return known.id;
        const id = sem("ImplicitInput", def.doc, `${def.id}/${context}/${name}`, {
            name,
            props: { context, provider: "caller" },
        });
        g.addEdge("DECLARES", def.id, id, { key: `${context}.${name}` });
        implicits.set(k, { def, context, name, id });
        return id;
    }

    /**
     * Bind every implicit input at every local site invoking its definition: a call-entry FLOWS_TO (not BINDS_INPUT,
     * which binds declared arguments) from what the caller has under
     * that name (its step's EnvVar, its job's MatrixVariables, its secret declaration or the repository Secret), or
     * from the caller's own implicit input when the caller is itself a composite action / reusable workflow. Inherited
     * secrets the callee declares are bound the same way. Worklist: binding may create the caller's implicit inputs.
     */
    function implicitBindings() {
        const sources = (site: string, context: string, name: string): string[] => {
            const sc = siteScopes.get(site)!;
            if (context === "env") {
                const own = sc.step && Object.hasOwn(sc.step.env, name) ? sc.step.env[name] : null;
                if (own) return [own];
                return sc.def.kind === "action" ? [implicit(sc.def, "env", name)] : [];
            }
            if (context === "matrix") {
                if (sc.job) return sc.job.matrix.vars.get(name) ?? [];
                return sc.def.kind === "action" ? [implicit(sc.def, "matrix", name)] : [];
            }
            // secrets, at a job with `secrets: inherit`: what `secrets.<name>` is in the caller.
            const repo = () =>
                synthetic("Secret", name, { provider: name === "GITHUB_TOKEN" ? "github" : "external" }, "secrets");
            if (name === "GITHUB_TOKEN" || sc.def.kind !== "workflow") return [repo()];
            // As in resolve(): the declaration, else what the caller itself inherits; plus the repository secret
            // when the caller also runs as a top-level workflow.
            const decl = sc.def.secrets.get(name.toLowerCase());
            const passed = decl ?? (sc.def.callable ? implicit(sc.def, "secrets", name) : null);
            return [...(passed ? [passed] : []), ...(sc.def.otherTriggers || !sc.def.callable ? [repo()] : [])];
        };
        const bound = new Set<string>();
        const bindAll = (
            site: string,
            target: string,
            context: string,
            name: string,
            extra: Record<string, unknown>
        ) => {
            const all = sources(site, context, name);
            for (const src of all)
                g.addEdge("FLOWS_TO", src, target, {
                    key: name,
                    props: {
                        kind: "value",
                        certainty: all.length > 1 ? "possible" : "definite",
                        via: "implicit",
                        call: "enter",
                        site,
                        implicit: context,
                        ...extra,
                    },
                });
        };
        // Declared secrets of reusable workflows called with `secrets: inherit`.
        for (const c of calls) {
            if (!inheritSites.has(c.site) || c.to.kind !== "workflow") continue;
            for (const [, secret] of c.to.secrets)
                bindAll(c.site, secret, "secrets", g.node(secret).name!.toUpperCase(), { inherited: true });
        }
        for (let done = 0; done !== implicits.size;) {
            done = implicits.size;
            for (const im of [...implicits.values()])
                for (const c of calls) {
                    const k = `${im.id}\0${c.site}`;
                    if (c.to !== im.def || bound.has(k)) continue;
                    if (im.context === "secrets" && !inheritSites.has(c.site)) continue;
                    bound.add(k);
                    bindAll(c.site, im.id, im.context, im.name, {});
                }
        }
    }

    // 6. Strongly connected components of the local invocation graph (Tarjan): an invocation inside one is cyclic.
    // Nothing is expanded per invocation, so a cycle cannot cause unbounded work; it is only reported.
    function cycles() {
        const succ = new Map<string, string[]>();
        for (const c of calls) succ.set(c.from.id, [...(succ.get(c.from.id) ?? []), c.to.id]);
        const index = new Map<string, number>();
        const low = new Map<string, number>();
        const comp = new Map<string, number>();
        const stack: string[] = [];
        const onStack = new Set<string>();
        let i = 0;
        let n = 0;
        const visit = (d: string) => {
            index.set(d, i);
            low.set(d, i++);
            stack.push(d);
            onStack.add(d);
            for (const w of succ.get(d) ?? []) {
                if (!index.has(w)) {
                    visit(w);
                    low.set(d, Math.min(low.get(d)!, low.get(w)!));
                } else if (onStack.has(w)) low.set(d, Math.min(low.get(d)!, index.get(w)!));
            }
            if (low.get(d) !== index.get(d)) return;
            let w: string;
            do {
                w = stack.pop()!;
                onStack.delete(w);
                comp.set(w, n);
            } while (w !== d);
            n++;
        };
        for (const d of defs) if (!index.has(d.id)) visit(d.id);
        const size = new Map<number, number>();
        for (const c of comp.values()) size.set(c, (size.get(c) ?? 0) + 1);
        for (const c of calls) {
            const cc = comp.get(c.from.id)!;
            if (cc !== comp.get(c.to.id) || (size.get(cc) === 1 && c.from !== c.to)) continue;
            c.edge.props = JSON.stringify({ cyclic: true });
            const s = g.node(c.site);
            diagnose(
                LANGUAGE,
                s.file!,
                c.site,
                locOf(s),
                "CYCLIC_INVOCATION",
                `${c.edge.key} is invoked from within its own invocation chain`
            );
        }
    }
}

type RunnerOs = "unix" | "windows" | "expression";

/** The OS of a job's runner from its `runs-on` labels (scalar, sequence or `{group, labels}`). A self-hosted Windows
 * runner without "windows" in any label is taken for Linux/macOS. */
function runnerOsOf(v: YamlView, node: string | null): RunnerOs {
    const labels = v.isMap(node) ? [v.get(node, "group")?.value ?? null, v.get(node, "labels")?.value ?? null] : [node];
    const all = labels.flatMap((l) => (v.isSeq(l) ? v.items(l) : [l])).map((l) => v.str(l) ?? "");
    return all.some((l) => l.includes("${{")) ? "expression" : all.some((l) => /windows/i.test(l)) ? "windows" : "unix";
}

/** The shell GitHub runs a `run:` script with (docs: jobs.<job_id>.steps[*].shell; composite actions require it). */
function effectiveShell(
    shell: string | null,
    composite: boolean,
    os: RunnerOs
): { dialect: Dialect | null; support: Dialect | "unsupported" | "ambiguous"; shellReason: string } {
    const no = (support: "unsupported" | "ambiguous", shellReason: string) => ({ dialect: null, support, shellReason });
    const yes = (dialect: Dialect, shellReason: string) => ({ dialect, support: dialect, shellReason });
    if (shell === null) {
        if (composite) return no("unsupported", "shell is required for run steps in composite actions");
        if (os === "expression")
            return no("ambiguous", "runs-on is an expression: the default shell depends on the OS");
        if (os === "windows") return no("unsupported", "default shell on Windows runners is pwsh");
        return yes("bash", "default shell on Linux/macOS: bash -e {0} (sh -e {0} when bash is not installed)");
    }
    if (shell.includes("${{")) return no("ambiguous", "shell is an expression");
    const s = shell.trim();
    if (s === "bash") return yes("bash", "bash --noprofile --norc -eo pipefail {0}");
    if (s === "sh") return yes("posix", "sh -e {0}");
    if (!s.includes("{0}")) return no("unsupported", `${s} is not a supported shell`);
    // A custom command template: classified by its program (after `env`).
    const words = s.split(/\s+/);
    const prog = posix.basename(words[0] === "env" || words[0].endsWith("/env") ? (words[1] ?? "") : words[0]);
    if (prog === "bash") return yes("bash", `custom shell ${s}`);
    if (prog === "sh" || prog === "dash") return yes("posix", `custom shell ${s}`);
    return no("unsupported", `custom shell ${s} runs ${prog || "an unknown program"}`);
}

function push<T>(m: Map<string, T[]>, k: string, x: T) {
    const key = k.toLowerCase();
    const a = m.get(key);
    if (a) a.push(x);
    else m.set(key, [x]);
}

const renderPath = (p: Path) => p.map((x, i) => (typeof x === "number" ? `[${x}]` : `${i ? "." : ""}${x}`)).join("");

const locOf = (n: NodeRow): Loc => ({
    startOffset: n.startOffset,
    endOffset: n.endOffset,
    line: n.line,
    col: n.col,
    endLine: n.endLine,
    endCol: n.endCol,
});
