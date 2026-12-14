// GitHub Actions semantic layer: a pass over the generic YAML graph (through YamlView) that adds what workflows and
// action metadata files declare. Every semantic node has a DERIVED_FROM edge to the AST node it was read from and copies
// that node's location. These are declared semantics, not runtime behaviour. Scripts and `${{ }}` expressions stay
// opaque: Script and Expression nodes point at their exact source, nothing is parsed or evaluated.
import { posix } from "node:path";
import { locator, type Graph } from "../graph.js";
import { nodeId, type NodeRow } from "../schema.js";
import { YamlView } from "../yaml/view.js";

export const LANGUAGE = "github-actions";

export const isWorkflowPath = (p: string) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
export const isActionPath = (p: string) => /(^|\/)action\.ya?ml$/.test(p);

export type GhaFile = { path: string; text: string; documents: string[]; errorDocs: Set<number> };

const EXPRESSION = /\$\{\{([\s\S]*?)\}\}/g;

export function githubActions(g: Graph, files: GhaFile[]) {
    const v = new YamlView(g);
    const locs = new Map(files.map((f) => [f.path, locator(f.text)]));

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
    const diagnose = (fileId: string, path: string, docId: string, code: string, message: string) => {
        const d = g.node(docId);
        const id = g.addNode({
            id: nodeId("Diagnostic", LANGUAGE, path, code),
            layer: "diagnostic",
            language: LANGUAGE,
            type: "Diagnostic",
            file: path,
            loc: locOf(d),
            name: code,
            value: message,
            props: { severity: "warning", document: 0 },
        });
        g.addEdge("CONTAINS", fileId, id);
    };

    // Phase 1: one Workflow / Action node per file, so references between files resolve whatever the file order.
    const workflows = new Map<string, string>(); // path -> Workflow id
    const actions = new Map<string, string>(); // directory ('' for the root) -> Action id
    const todo: [string, string, string][] = []; // [kind, semantic id, root map id]
    for (const f of files) {
        const workflow = isWorkflowPath(f.path);
        if (!workflow && !isActionPath(f.path)) continue;
        const fileId = nodeId("File", f.path);
        const docId = f.documents[0];
        if (!docId) continue;
        if (f.errorDocs.has(0)) {
            diagnose(
                fileId,
                f.path,
                docId,
                "SEMANTIC_SKIPPED",
                "Document has YAML errors; GitHub Actions semantics not generated"
            );
            continue;
        }
        const root = v.root(docId);
        if (!v.isMap(root)) {
            diagnose(fileId, f.path, docId, "SEMANTIC_SKIPPED", "Document root is not a mapping");
            continue;
        }
        const name = v.str(v.get(root, "name")?.value ?? null);
        const kind = workflow ? "Workflow" : "Action";
        const id = sem(kind, docId, "", {
            name: name ?? f.path,
            props: { path: f.path, multiDocument: f.documents.length > 1 ? true : undefined },
        });
        if (workflow) workflows.set(f.path, id);
        else actions.set(posix.dirname(f.path) === "." ? "" : posix.dirname(f.path), id);
        todo.push([kind, id, root]);
        expressions(docId);
    }

    // Phase 2: contents.
    for (const [kind, id, root] of todo) {
        if (kind === "Workflow") workflow(id, root);
        else action(id, root);
    }

    function workflow(wf: string, root: string) {
        // Triggers: `on: push`, `on: [push, pull_request]` or `on: { push: {...}, ... }`.
        const on = v.get(root, "on")?.value ?? null;
        const triggers: [string | null, string, string | null][] = v.isMap(on)
            ? v.entries(on).map((e) => [e.key, e.pair, e.value])
            : v.isSeq(on)
              ? v.items(on).map((i) => [v.str(i), i, null])
              : v.isScalar(on)
                ? [[v.str(on), on, null]]
                : [];
        triggers.forEach(([event, from, body], i) => {
            const t = sem("Trigger", from, `${wf}/${i}`, { name: event });
            g.addEdge("HAS_TRIGGER", wf, t, { idx: i });
            if (event === "workflow_call" || event === "workflow_dispatch") {
                declare(t, "Input", v.get(body, "inputs")?.value ?? null, { kind: "input", trigger: event });
                if (event === "workflow_call") {
                    declare(t, "Input", v.get(body, "secrets")?.value ?? null, { kind: "secret", trigger: event });
                    declare(t, "Output", v.get(body, "outputs")?.value ?? null, { trigger: event });
                }
            }
        });

        const wfEnv = declare(wf, "EnvVar", v.get(root, "env")?.value ?? null);
        const wfPerms = permissions(wf, root);

        const jobs = v.entries(v.get(root, "jobs")?.value ?? null);
        const jobIds = new Map<string, string>();
        const jobNodes = jobs.map((j, i) => {
            const isReusable = !!v.get(j.value, "uses");
            const id = sem("Job", j.pair, wf, {
                name: j.key,
                props: {
                    kind: isReusable ? "reusable-workflow" : "steps",
                    name: v.str(v.get(j.value, "name")?.value ?? null),
                },
            });
            g.addEdge("HAS_JOB", wf, id, { idx: i });
            if (j.key !== null) jobIds.set(j.key, id);
            return [id, j] as const;
        });
        for (const [job, j] of jobNodes) {
            const needs = v.get(j.value, "needs")?.value ?? null;
            const needed = v.isSeq(needs) ? v.items(needs) : v.isScalar(needs) ? [needs] : [];
            needed.forEach((n, i) => {
                const name = v.str(n);
                const target =
                    (name !== null && jobIds.get(name)) ||
                    unresolved(n, `${job}/${i}`, "job", name, "no job with this id in the workflow");
                g.addEdge("DEPENDS_ON", job, target, { key: name ?? undefined, idx: i });
            });
            condition(job, j.value);
            declare(job, "Output", v.get(j.value, "outputs")?.value ?? null);
            const env = { ...wfEnv, ...declare(job, "EnvVar", v.get(j.value, "env")?.value ?? null) };
            for (const decl of Object.values(env)) g.addEdge("SCOPES", decl, job);
            // A job without its own `permissions` gets the workflow's.
            if (!permissions(job, j.value).length) for (const p of wfPerms) g.addEdge("SCOPES", p, job);
            const uses = v.get(j.value, "uses");
            if (uses) invoke(job, uses.value, "workflow");
            steps(job, v.get(j.value, "steps")?.value ?? null, env);
        }
    }

    function action(act: string, root: string) {
        declare(act, "Input", v.get(root, "inputs")?.value ?? null, { kind: "input" });
        declare(act, "Output", v.get(root, "outputs")?.value ?? null);
        const runs = v.get(root, "runs")?.value ?? null;
        const using = v.str(v.get(runs, "using")?.value ?? null);
        const n = g.nodes.get(act)!;
        n.props = JSON.stringify({ ...g.props(act), using: using ?? undefined });
        if (using === "composite") steps(act, v.get(runs, "steps")?.value ?? null, {});
    }

    function steps(owner: string, seq: string | null, env: Record<string, string>) {
        let prev: string | null = null;
        v.items(seq).forEach((s, i) => {
            const uses = v.get(s, "uses");
            const run = v.get(s, "run");
            const step = sem("Step", s, `${owner}/${i}`, {
                name: v.str(v.get(s, "name")?.value ?? null) ?? v.str(v.get(s, "id")?.value ?? null),
                props: {
                    index: i,
                    id: v.str(v.get(s, "id")?.value ?? null),
                    kind: uses ? "action" : run ? "run" : "unknown",
                },
            });
            g.addEdge("HAS_STEP", owner, step, { idx: i });
            if (prev) g.addEdge("PRECEDES", prev, step);
            prev = step;
            condition(step, s);
            const scoped = { ...env, ...declare(step, "EnvVar", v.get(s, "env")?.value ?? null) };
            for (const decl of Object.values(scoped)) g.addEdge("SCOPES", decl, step);
            if (uses) invoke(step, uses.value, "action");
            if (run?.value && v.isScalar(run.value)) {
                const script = sem("Script", run.value, step, {
                    props: { shell: v.str(v.get(s, "shell")?.value ?? null) },
                });
                g.addEdge("EXECUTES", step, script);
            }
        });
    }

    /** One node per entry of a mapping (inputs, outputs, env), DECLARES from `owner`. Returns name -> node id. */
    function declare(owner: string, type: string, map: string | null, props: Record<string, unknown> = {}) {
        const out: Record<string, string> = {};
        v.entries(map).forEach((e, i) => {
            const id = sem(type, e.pair, `${owner}/${type}/${JSON.stringify(props)}/${i}`, { name: e.key, props });
            g.addEdge("DECLARES", owner, id, { key: e.key ?? undefined, idx: i });
            if (e.key !== null) out[e.key] = id; // a duplicate key: the last one wins, as in GitHub's loader
        });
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

    function condition(owner: string, map: string | null) {
        const c = v.get(map, "if")?.value ?? null;
        if (c) g.addEdge("HAS_CONDITION", owner, sem("Condition", c, owner, { value: v.str(c) }));
    }

    /** A `uses:` site: a local action / workflow in this repository, an external one, or an unresolved reference. */
    function invoke(site: string, usesNode: string | null, kind: "action" | "workflow") {
        const ref = v.str(usesNode);
        const rel = kind === "action" ? "CALLS_ACTION" : "CALLS_WORKFLOW";
        const from = usesNode ?? site;
        let target: string;
        if (ref === null || !ref.trim()) target = unresolved(from, site, kind, ref, "empty or non-scalar uses");
        else if (ref.includes("${{")) target = unresolved(from, site, kind, ref, "dynamic (expression in uses)");
        else if (ref.startsWith("./")) {
            const p = posix.normalize(ref.slice(2)).replace(/\/$/, "");
            const local = p === "." ? "" : p;
            if (local === ".." || local.startsWith("../"))
                target = unresolved(from, site, kind, ref, "path leaves the repository");
            else if (kind === "workflow")
                target = workflows.get(local) ?? unresolved(from, site, kind, ref, `no workflow at ${local}`);
            else
                target =
                    actions.get(local) ??
                    unresolved(from, site, kind, ref, `no action.yml or action.yaml in ${local || "."}`);
        } else if (kind === "action" && ref.startsWith("docker://")) target = external("docker", ref);
        else if (/^[^/@\s]+\/[^@\s]+@\S+$/.test(ref)) target = external(kind, ref);
        else target = unresolved(from, site, kind, ref, "not a recognised uses reference");
        g.addEdge(rel, site, target, { key: ref ?? undefined });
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

    function unresolved(from: string, site: string, kind: string, ref: string | null, reason: string) {
        return sem("UnresolvedReference", from, site, { name: ref, props: { kind, reason } }, "reference");
    }

    /** Expression nodes for every `${{ ... }}` in the raw source of the document's scalars, at exact offsets. */
    function expressions(docId: string) {
        const stack = [docId];
        while (stack.length) {
            const id = stack.pop()!;
            for (const e of g.out(id, "SON")) stack.push(e.to);
            const n = g.node(id);
            if (n.type !== "Scalar") continue;
            const raw = (g.props(id).raw as string) ?? "";
            const loc = locs.get(n.file!)!;
            for (const m of raw.matchAll(EXPRESSION)) {
                const start = n.startOffset! + m.index;
                const x = g.addNode({
                    id: nodeId("Expression", LANGUAGE, id, m.index),
                    layer: "semantic",
                    language: LANGUAGE,
                    type: "Expression",
                    file: n.file,
                    loc: loc(start, start + m[0].length),
                    value: m[1].trim(),
                    props: { raw: m[0] },
                });
                g.addEdge("DERIVED_FROM", x, id);
            }
        }
    }
}

const locOf = (n: NodeRow) => ({
    startOffset: n.startOffset,
    endOffset: n.endOffset,
    line: n.line,
    col: n.col,
    endLine: n.endLine,
    endCol: n.endCol,
});
