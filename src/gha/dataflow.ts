// Data flow over the GitHub Actions graph: a pass after semantics (which already added each expression reference's
// incoming FLOWS_TO and the READS from its expression, where the resolution is known). This pass adds, from the
// graph's own relationships and nothing else:
//   - transfer edges inside each expression AST (operand -> operation, per GitHub's expression semantics);
//   - AST root -> Expression -> the declaration, condition or command the expression's value is written into;
//   - call-entry / call-return edges from every BINDS_INPUT / BINDS_OUTPUT, and HAS_DEFAULT edges (unsited);
//   - each command's process environment, as EnvironmentEntry nodes fed by the variables in scope.
// Nothing is evaluated, no command is parsed, and nothing flows out of a Script, a Condition, an EnvironmentEntry, a
// Context or an ExternalReference input: those are consumers or boundaries (an external action's summary, applied by
// semantics, adds its own input -> output transfers).
import type { Graph } from "../graph.js";
import { nodeId, type EdgeRow, type Rel } from "../schema.js";
import { EXPR_LANGUAGE } from "./expressions.js";
import { LANGUAGE } from "./semantics.js";

/** How an operand's value relates to the operation's result. See espyal-docs semantics/expression-transfer.md. */
export type FlowKind =
    | "value" // passes unchanged
    | "member" // a part of it (property, index or object filter)
    | "select" // may be the result, as one of several alternatives
    | "transform" // the result is computed from it and carries its content (format, join, toJSON, fromJSON)
    | "interpolate" // embedded in text with other parts (a scalar's literal text, a command)
    | "predicate" // the result is a boolean computed from it
    | "selector" // chooses which value is read, without being part of it (dynamic index, hashFiles pattern)
    | "size" // the result is the length or count of it (shell `${#X}`)
    | "store" // it becomes a part of the result (an object property, array element, or spread into one); reading the part back is `member`
    | "unknown"; // no transfer model

type Role = { kind: FlowKind; certainty?: "possible" };
/** Transfer models of GitHub's functions (@actions/expressions funcs.js, plus the field-specific status functions and
 * hashFiles), by lower-cased name: the role of argument i. */
const FUNCTIONS: Record<string, (i: number, n: number) => Role> = {
    format: () => ({ kind: "transform" }), // the template and every value end up in the string
    join: () => ({ kind: "transform" }), // the elements and the separator
    tojson: () => ({ kind: "transform" }),
    fromjson: () => ({ kind: "transform" }),
    contains: () => ({ kind: "predicate" }),
    startswith: () => ({ kind: "predicate" }),
    endswith: () => ({ kind: "predicate" }),
    // case(pred1, val1, ..., default): predicates choose; values and the default are alternatives.
    case: (i, n) => (i % 2 === 0 && i < n - 1 ? { kind: "predicate" } : { kind: "select", certainty: "possible" }),
    hashfiles: () => ({ kind: "selector" }), // patterns select files; the result is a hash of their contents
    success: () => ({ kind: "predicate" }),
    failure: () => ({ kind: "predicate" }),
    always: () => ({ kind: "predicate" }),
    cancelled: () => ({ kind: "predicate" }),
};

/** Semantic nodes an expression's value is written into (when the expression is in their value position). */
const HOLDERS = new Set(["EnvVar", "Output", "Argument", "DefaultValue", "MatrixVariable", "Condition", "Script"]);

export function dataflow(g: Graph) {
    const edges = [...g.edges]; // snapshot: this pass only adds
    const into = new Map<string, EdgeRow[]>();
    for (const e of edges) {
        const k = `${e.rel}\0${e.to}`;
        const a = into.get(k);
        if (a) a.push(e);
        else into.set(k, [e]);
    }
    const incoming = (id: string, rel: Rel) => into.get(`${rel}\0${id}`) ?? [];
    const flow = (from: string, to: string, props: Record<string, unknown>, key?: string) =>
        g.addEdge("FLOWS_TO", from, to, { key, props: { ...props, certainty: props.certainty ?? "definite" } });
    const children = (id: string) => g.out(id, "SON").filter((e) => g.node(e.to).language === EXPR_LANGUAGE);
    const isReference = (id: string) => g.out(id, "REFERS_TO").length > 0;

    // 1. Expressions: AST transfer edges, root -> Expression, Expression -> the value it is written into.
    for (const x of [...g.nodes.values()]) {
        if (x.type !== "Expression" || x.language !== LANGUAGE) continue;
        const p = g.props(x.id);
        const [root] = g.out(x.id, "CONTAINS");
        // A failed or disallowed expression is not evaluated by GitHub (or not at all): no flow.
        if (!root || p.error !== undefined) continue;
        ast(root.to);
        flow(root.to, x.id, { kind: "value", via: "CONTAINS" });
        const [owner] = incoming(x.id, "HAS_EXPRESSION");
        const o = owner && g.node(owner.from);
        if (!o || p.key || !HOLDERS.has(o.type) || /\.description$/.test(p.path as string)) continue;
        const command = o.type === "Script";
        const kind: FlowKind = command || p.embedded ? "interpolate" : o.type === "MatrixVariable" ? "select" : "value";
        const certainty = kind === "select" ? "possible" : "definite";
        flow(x.id, o.id, { kind, certainty, via: "HAS_EXPRESSION", channel: command ? "command-text" : undefined });
        g.addEdge("WRITES", x.id, o.id, { props: { kind, channel: command ? "command-text" : undefined } });
    }

    /** Operand -> operation edges below `id`. A reference's value comes from its declarations (added by resolve), so
     * its own chain is not walked, except for dynamic indexes, which select it. */
    function ast(id: string) {
        const n = g.node(id);
        if (isReference(id)) {
            for (let a: string | undefined = id; a && g.node(a).type === "IndexAccess";) {
                const kids = children(a);
                const index = kids.find((e) => e.key === "index");
                if (index && !["Literal", "Star"].includes(g.node(index.to).type)) {
                    ast(index.to);
                    flow(index.to, id, { kind: "selector", via: "SON" });
                }
                a = kids.find((e) => e.key === "expr")?.to;
            }
            return;
        }
        const kids = children(id);
        for (const e of kids) ast(e.to);
        const role = (e: EdgeRow): Role | null => {
            switch (n.type) {
                case "Grouping":
                    return { kind: "value" };
                case "IndexAccess": // `fromJSON(x).a`, `fromJSON(x)[i]`, `fromJSON(x).*.a`
                    if (e.key === "expr") return { kind: "member" };
                    return ["Literal", "Star"].includes(g.node(e.to).type) ? null : { kind: "selector" };
                case "Unary": // `!` is GitHub's only unary operator
                case "Binary": // comparisons only
                    return { kind: "predicate" };
                case "Logical": // `&&` / `||` return one of their operands (evaluator.js visitLogical)
                    return { kind: "select", certainty: "possible" };
                case "FunctionCall": {
                    const model = FUNCTIONS[(n.name ?? "").toLowerCase()];
                    return model ? model(e.idx ?? 0, kids.length) : { kind: "unknown", certainty: "possible" };
                }
            }
            return null;
        };
        for (const e of kids) {
            const r = role(e);
            if (!r) continue;
            const fn = n.type === "FunctionCall" ? (n.name ?? undefined) : undefined;
            flow(e.to, id, {
                kind: r.kind,
                certainty: r.certainty,
                via: "SON",
                function: fn,
                arg: fn ? e.idx : undefined,
            });
        }
    }

    // 2. Invocations: each binding is a call-entry (BINDS_INPUT) or call-return (BINDS_OUTPUT) edge of its site.
    for (const e of edges) {
        if (e.rel !== "BINDS_INPUT" && e.rel !== "BINDS_OUTPUT") continue;
        const from = g.node(e.from);
        const to = g.node(e.to);
        // `secrets: inherit` stands for a set of secrets, not a value: semantics binds each inherited secret itself.
        if (from.type === "Argument" && g.props(from.id).kind === "inherit") continue;
        if (to.type === "UnresolvedReference") continue;
        const p = JSON.parse(e.props!) as Record<string, unknown>;
        const site = p.site as string;
        const crosses = g.node(site).type === "Step" ? "action" : "workflow";
        const call = e.rel === "BINDS_INPUT" ? "enter" : "exit";
        flow(e.from, e.to, { kind: "value", via: e.rel, call, site, crosses, default: p.default }, e.key ?? undefined);
    }
    // Defaults. A top-level (workflow_dispatch) input's default applies when the dispatcher passes no value. A callee
    // input's default is bound per site above; for an unknown caller (a definition reached without a call string, or
    // with no local caller at all) it is also possible, through an edge the traversal admits only without a caller.
    for (const e of edges) {
        if (e.rel !== "HAS_DEFAULT") continue;
        const trigger = g.props(e.from).trigger;
        const callee = trigger === "workflow_call" || trigger === undefined;
        flow(e.to, e.from, {
            kind: "value",
            certainty: "possible",
            via: "HAS_DEFAULT",
            callerUnknown: callee || undefined,
        });
    }

    // 3. Process environment of each command: one EnvironmentEntry per variable in scope of its step (and, in a
    // composite action, per caller variable the action is known to receive), fed by that variable.
    for (const s of [...g.nodes.values()]) {
        if (s.type !== "Script" || s.language !== LANGUAGE) continue;
        const [exec] = incoming(s.id, "EXECUTES");
        const step = exec.from;
        const scalar = g.out(s.id, "DERIVED_FROM")[0].to;
        const vars = new Map<string, string>();
        for (const e of incoming(step, "SCOPES")) {
            const d = g.node(e.from);
            if (d.type === "EnvVar" && d.name !== null) vars.set(d.name, d.id);
        }
        const [owner] = incoming(step, "HAS_STEP");
        if (g.node(owner.from).type === "Action")
            for (const d of g.out(owner.from, "DECLARES").map((e) => g.node(e.to)))
                if (d.type === "ImplicitInput" && g.props(d.id).context === "env" && !vars.has(d.name!))
                    vars.set(d.name!, d.id);
        for (const [name, decl] of [...vars].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
            const sc = g.node(scalar);
            const entry = g.addNode({
                id: nodeId("EnvironmentEntry", LANGUAGE, s.id, name),
                layer: "semantic",
                language: LANGUAGE,
                type: "EnvironmentEntry",
                file: sc.file,
                loc: {
                    startOffset: sc.startOffset,
                    endOffset: sc.endOffset,
                    line: sc.line,
                    col: sc.col,
                    endLine: sc.endLine,
                    endCol: sc.endCol,
                },
                name,
                props: { command: s.id },
            });
            g.addEdge("DERIVED_FROM", entry, scalar);
            g.addEdge("DECLARES", s.id, entry, { key: name });
            flow(decl, entry, { kind: "value", via: "SCOPES", channel: "environment" }, name);
        }
    }
}
