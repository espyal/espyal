// Context-sensitive data-flow traversal over FLOWS_TO. The stored graph shares every definition between its invocations
// and labels call-entry / call-return edges with their site; this traversal is where invocation contexts are enforced:
// a state is (node, call string), entering pushes the site, returning must pop the same site (or, with an empty call
// string, returns to any caller: the value was reached inside the definition). An edge that crosses several nested
// invocations at once (runner state written in a shell file run by a composite action's step) lists them in `sites`,
// outermost first, ending with `site`: it pushes or pops them together. Cypher's variable-length paths cannot
// match calls with returns, so the FLOWS_TO edges are loaded and searched here (breadth-first: shortest paths first).
import type { Graph } from "./graph.js";
import { NODE } from "./schema.js";
import type { GraphDb } from "./store.js";

export type FlowNode = {
    id: string;
    layer: string;
    language: string | null;
    type: string;
    file: string | null;
    line: number | null;
    col: number | null;
    name: string | null;
    value: string | null;
    props: Record<string, unknown>;
};
export type FlowEdge = { from: string; to: string; key: string | null; props: Record<string, unknown> };
/** Why a path ends: an origin with no incoming value, a consumer with no outgoing one, or a traversal bound. */
export type Boundary = { kind: string; detail: string };
export type PathNode = Pick<FlowNode, "id" | "type" | "name" | "file" | "line" | "col"> & {
    context: string[]; // call string, outermost site first
    resolution?: string; // for an expression reference: its REFERS_TO resolution(s)
};
export type PathEdge = Omit<FlowEdge, "props"> & Record<string, unknown> & { unknownCaller?: true };
export type FlowPath = {
    nodes: PathNode[]; // in value order (source first), whatever the search direction
    edges: PathEdge[];
    hops: number;
    certainty: "definite" | "conditional" | "possible"; // the weakest edge
    contextDependent: boolean; // crosses an invocation (call-entry / call-return edge)
    end: Boundary; // forward: why the value goes no further; backward: where it comes from
};
export type TraceOptions = {
    from?: string[];
    to?: string[];
    context?: string[]; // initial call string (outermost first): start inside these invocations
    maxDepth?: number; // hops
    maxCallDepth?: number; // call-string length
    maxPaths?: number;
};
export type TraceResult = {
    direction: "forward" | "backward";
    from: string[];
    to: string[];
    context: string[];
    paths: FlowPath[];
    states: number; // (node, context) pairs visited
    incomplete: { node: string; context: string[]; reason: string }[]; // bounds hit and recursion refused
    truncated: boolean; // more paths than maxPaths
};

const RANK = { definite: 0, conditional: 1, possible: 2 } as const;

export class FlowGraph {
    readonly nodes = new Map<string, FlowNode>();
    private readonly out = new Map<string, FlowEdge[]>();
    private readonly in = new Map<string, FlowEdge[]>();
    private readonly refs = new Map<string, Record<string, unknown>[]>(); // reference node -> REFERS_TO props
    private readonly refTargets = new Map<string, string[]>();
    private readonly owner = new Map<string, string>(); // Expression -> owner (HAS_EXPRESSION)
    private readonly holders = new Set<string>(); // nodes with expressions in their value (HAS_EXPRESSION sources)
    private readonly declaredBy = new Map<string, string>(); // declaration -> its declaring element (DECLARES)
    private readonly callee = new Map<string, string[]>(); // invocation site -> CALLS_ACTION / _WORKFLOW / _SCRIPT targets
    private readonly bound = new Map<string, string[]>(); // Argument -> BINDS_INPUT targets

    constructor(
        nodes: FlowNode[],
        flows: FlowEdge[],
        refersTo: { from: string; to: string; props: Record<string, unknown> }[],
        hasExpression: { from: string; to: string }[],
        links: { rel: string; from: string; to: string }[] = [] // DECLARES, CALLS_*, BINDS_INPUT
    ) {
        for (const n of nodes) this.nodes.set(n.id, n);
        // Sorted adjacency: the same graph always gives the same paths (one key per edge, not per comparison).
        const keyed = flows.map((e) => ({ e, k: sig(e) }));
        const sorted = keyed.sort((a, b) => cmp(a.k, b.k)).map((x) => x.e);
        for (const e of sorted) {
            push(this.out, e.from, e);
            push(this.in, e.to, e);
        }
        for (const r of refersTo) {
            push(this.refs, r.from, r.props);
            push(this.refTargets, r.from, r.to);
        }
        for (const h of hasExpression) {
            this.owner.set(h.to, h.from);
            this.holders.add(h.from);
        }
        for (const l of links)
            if (l.rel === "DECLARES") this.declaredBy.set(l.to, l.from);
            else if (l.rel === "BINDS_INPUT") push(this.bound, l.from, l.to);
            else push(this.callee, l.from, l.to);
    }

    static fromGraph(g: Graph): FlowGraph {
        const parse = (p: string | null) => (p ? (JSON.parse(p) as Record<string, unknown>) : {});
        const edges = (rel: string) => g.edges.filter((e) => e.rel === rel);
        return new FlowGraph(
            [...g.nodes.values()].map((n) => ({ ...n, props: parse(n.props) })),
            edges("FLOWS_TO").map((e) => ({ from: e.from, to: e.to, key: e.key, props: parse(e.props) })),
            edges("REFERS_TO").map((e) => ({ from: e.from, to: e.to, props: parse(e.props) })),
            edges("HAS_EXPRESSION"),
            g.edges.filter((e) => LINKS.includes(e.rel))
        );
    }

    static async fromDb(db: GraphDb): Promise<FlowGraph> {
        const parse = (p: unknown) => (p ? (JSON.parse(p as string) as Record<string, unknown>) : {});
        const num = (x: unknown) => (x === null || x === undefined ? null : Number(x));
        const nodes = await db.query(
            `MATCH (n:${NODE}) RETURN n.id AS id, n.layer AS layer, n.language AS language, n.type AS type, n.file AS file, n.line AS line, n.col AS col, n.name AS name, n.value AS value, n.props AS props`
        );
        const rel = (r: string) =>
            db.query(`MATCH (a:${NODE})-[e:${r}]->(b:${NODE}) RETURN a.id AS f, b.id AS t, e.key AS k, e.props AS p`);
        return new FlowGraph(
            nodes.map((n) => ({
                ...(n as Omit<FlowNode, "props" | "line" | "col">),
                line: num(n.line),
                col: num(n.col),
                props: parse(n.props),
            })),
            (await rel("FLOWS_TO")).map((e) => ({
                from: e.f as string,
                to: e.t as string,
                key: e.k as string | null,
                props: parse(e.p),
            })),
            (await rel("REFERS_TO")).map((e) => ({ from: e.f as string, to: e.t as string, props: parse(e.p) })),
            (await rel("HAS_EXPRESSION")).map((e) => ({ from: e.f as string, to: e.t as string })),
            (
                await Promise.all(
                    LINKS.map(async (r) =>
                        (await rel(r)).map((e) => ({ rel: r, from: e.f as string, to: e.t as string }))
                    )
                )
            ).flat()
        );
    }

    /**
     * Paths from `from` (forward), to `to` (backward), or between them. Forward without `to`: one shortest path to
     * each node where the value stops (no outgoing flow in its context). Backward without `from`: one shortest path
     * from each origin. With both: one shortest path to each `to` node reached (forward from `from`).
     */
    trace(o: TraceOptions): TraceResult {
        const from = o.from ?? [];
        const to = o.to ?? [];
        if (!from.length && !to.length) throw new Error("espyal: trace needs --from or --to");
        for (const id of [...from, ...to]) if (!this.nodes.has(id)) throw new Error(`espyal: no node ${id}`);
        const forward = from.length > 0;
        const starts = forward ? from : to;
        const targets = forward && to.length ? new Set(to) : null;
        const maxDepth = o.maxDepth ?? 100;
        const maxCall = o.maxCallDepth ?? 8;
        const maxPaths = o.maxPaths ?? 200;
        const context = o.context ?? [];

        type State = { node: string; stack: string[]; depth: number; prev: string | null; edge: PathEdge | null };
        const seen = new Map<string, State>();
        const keyOf = (n: string, s: string[]) => `${n}|${s.join(",")}`;
        const queue: string[] = [];
        for (const s of [...starts].sort()) {
            const k = keyOf(s, context);
            if (seen.has(k)) continue;
            seen.set(k, { node: s, stack: context, depth: 0, prev: null, edge: null });
            queue.push(k);
        }
        const incomplete: TraceResult["incomplete"] = [];
        const bounded = new Map<string, string>(); // state key -> the bound that stopped it
        const ends = new Map<string, string>(); // end node -> state key (first = shortest)
        for (let qi = 0; qi < queue.length; qi++) {
            const k = queue[qi];
            const st = seen.get(k)!;
            if (targets?.has(st.node) && st.prev !== null) {
                if (!ends.has(st.node)) ends.set(st.node, k);
                continue;
            }
            const edges = (forward ? this.out : this.in).get(st.node) ?? [];
            let moves = 0;
            const stop = (reason: string) => {
                incomplete.push({ node: st.node, context: st.stack, reason });
                if (!bounded.has(k)) bounded.set(k, reason);
            };
            for (const e of edges) {
                const call = e.props.call as string | undefined;
                const site = e.props.site as string;
                const chain = (e.props.sites as string[] | undefined) ?? [site];
                let stack = st.stack;
                let unknownCaller = false;
                // Forward, entering pushes; backward, a return edge is the way into the callee.
                const push = call !== undefined && (call === "enter") === forward;
                // A default bound by no known site (`callerUnknown`): only where the caller is not known.
                if (e.props.callerUnknown) {
                    if (stack.length) continue;
                    unknownCaller = true;
                } else if (call !== undefined && push) {
                    if (chain.some((x) => stack.includes(x))) {
                        stop(`recursive invocation at ${site} not expanded`);
                        continue;
                    }
                    if (stack.length + chain.length > maxCall) {
                        stop(`call depth bound ${maxCall} reached`);
                        continue;
                    }
                    stack = [...stack, ...chain];
                } else if (call !== undefined) {
                    // The innermost sites of the call string must be the chain's (fewer when the path started inside).
                    const n = Math.min(stack.length, chain.length);
                    if (stack.slice(-n).some((x, i) => x !== chain[chain.length - n + i])) continue; // another invocation's binding: not on this path
                    unknownCaller = n < chain.length;
                    stack = stack.slice(0, stack.length - n);
                }
                moves++;
                if (st.depth >= maxDepth) {
                    stop(`depth bound ${maxDepth} reached`);
                    moves = 0;
                    break;
                }
                const next = forward ? e.to : e.from;
                const nk = keyOf(next, stack);
                if (seen.has(nk)) continue;
                const edge: PathEdge = { from: e.from, to: e.to, key: e.key, ...e.props };
                if (unknownCaller) edge.unknownCaller = true;
                // Into or out of a repository script: assumed to be in the runner's workspace as in the snapshot.
                if (call && this.targets(site).some((t) => t.type === "File")) edge.workspace = "assumed-checkout";
                seen.set(nk, { node: next, stack, depth: st.depth + 1, prev: k, edge });
                queue.push(nk);
            }
            // Where the value stops in this context (a bound reached is an end too, reported as such). Backward, an
            // input reached without a caller is an origin even when defaults or known callers also flow into it: a
            // dispatcher, or a caller outside the repository, may supply it.
            const origin = !forward && !targets && !st.stack.length && this.nodes.get(st.node)!.type === "Input";
            if ((!moves || origin) && !targets && !ends.has(st.node)) ends.set(st.node, k);
        }

        const paths: FlowPath[] = [];
        for (const [node, k] of ends) {
            const nodes: PathNode[] = [];
            const edges: PathEdge[] = [];
            for (let s: State | undefined = seen.get(k); s; s = s.prev ? seen.get(s.prev) : undefined) {
                nodes.push(this.pathNode(s.node, s.stack));
                if (s.edge) edges.push(s.edge);
            }
            if (forward) {
                nodes.reverse();
                edges.reverse();
            }
            const certainty = edges.reduce<FlowPath["certainty"]>((w, e) => {
                const c = (e.certainty as FlowPath["certainty"]) ?? "definite";
                return RANK[c] > RANK[w] ? c : w;
            }, "definite");
            paths.push({
                nodes,
                edges,
                hops: edges.length,
                certainty,
                contextDependent: edges.some((e) => e.call !== undefined),
                end: bounded.has(k)
                    ? { kind: "bound", detail: bounded.get(k)! }
                    : this.boundary(node, forward ? "forward" : "backward"),
            });
        }
        paths.sort(
            (a, b) => a.hops - b.hops || cmp(a.nodes.at(-1)!.id + a.nodes[0].id, b.nodes.at(-1)!.id + b.nodes[0].id)
        );
        return {
            direction: forward ? "forward" : "backward",
            from,
            to,
            context,
            paths: paths.slice(0, maxPaths),
            states: seen.size,
            incomplete,
            truncated: paths.length > maxPaths,
        };
    }

    private targets(site: string | undefined): FlowNode[] {
        return (this.callee.get(site ?? "") ?? []).map((t) => this.nodes.get(t)!);
    }
    /** The target of an invocation: a resolved one when there is one, else the last (an unresolved reference). */
    private target(site: string | undefined): FlowNode | undefined {
        const ts = this.targets(site);
        return ts.find((t) => t.type !== "UnresolvedReference") ?? ts.at(-1);
    }

    private pathNode(id: string, context: string[]): PathNode {
        const n = this.nodes.get(id)!;
        const r = this.refs.get(id);
        const resolution = r ? [...new Set(r.map((p) => p.resolution as string))].join("/") : undefined;
        return { id, type: n.type, name: n.name, file: n.file, line: n.line, col: n.col, context, resolution };
    }

    /** Why the value starts (backward) or stops (forward) at `id`. */
    boundary(id: string, direction: "forward" | "backward"): Boundary {
        const n = this.nodes.get(id)!;
        const p = n.props;
        if (direction === "forward") {
            const outs = this.out.get(id)?.length ?? 0;
            if (n.type === "Script")
                return { kind: "command-text", detail: "interpolated into an opaque command (no script frontend yet)" };
            if (n.type === "Interpolation")
                return {
                    kind: "command-text",
                    detail: `spliced into shell text (${String(p.quoting)}, ${String(p.context)}) before the shell parses it`,
                };
            if (n.type === "EnvironmentEntry")
                return p.ineffective
                    ? {
                          kind: "ineffective-env",
                          detail: `${n.name}: a runner default variable, which env: cannot override (the runner's value applies)`,
                      }
                    : {
                          kind: "process-environment",
                          detail: `${n.name} in the environment of the command (not read by its analysed top-level shell code)`,
                      };
            if (n.type === "Condition")
                return { kind: "condition", detail: "decides whether its element runs (HAS_CONDITION); not a value" };
            if (n.type === "ExternalReference")
                return {
                    kind: "external-input",
                    detail: `input of external ${String(p.of)} (no definition to follow)`,
                };
            if (n.type === "Expression") {
                const o = this.owner.get(id);
                const on = o ? this.nodes.get(o) : undefined;
                return {
                    kind: "field",
                    detail: `consumed by ${String(p.field)} at ${String(p.path)}${on ? ` (${on.type})` : ""}`,
                };
            }
            // A file write ending a path (a `to` target) is explained as the write, though its versions continue.
            if (n.type === "FileWrite" && n.language === "bash") return this.shell(n, true);
            if (outs) return { kind: "context", detail: "continues only in another invocation context" };
            if (n.type === "ResourceVersion") return this.version(n, true);
            if (n.type === "CallOutput" && p.provider === "command")
                return { kind: "unreferenced-output", detail: `step output ${n.name} is not referenced` };
            if (n.language === "bash") return this.shell(n, true);
            if (n.type === "Argument") {
                const site = this.declaredBy.get(id);
                const target = this.target(site);
                const binds = (this.bound.get(id) ?? []).map((t) => this.nodes.get(t)!);
                const missing =
                    target?.type === "UnresolvedReference"
                        ? target
                        : binds.find((b) => b.type === "UnresolvedReference");
                if (missing)
                    return {
                        kind: "unresolved-callee",
                        detail: `argument ${n.name} of an invocation that binds nothing: ${String(missing.props.reason)}`,
                    };
            }
            if (n.type === "EnvVar")
                return {
                    kind: "action-environment",
                    detail: `${n.name} is in scope only of steps that run actions (their processes are not analysed), or of none`,
                };
            const def =
                n.type === "Input" || n.type === "Output" ? this.nodes.get(this.declaredBy.get(id) ?? "") : undefined;
            if (def?.type === "Action" && def.props.using !== "composite")
                return {
                    kind: "action-program",
                    detail: `input of a ${String(def.props.using ?? "non-composite")} action, read by its program (not analysed)`,
                };
            return { kind: "unused", detail: `no modelled consumer of this ${n.type}` };
        }
        // backward: an origin
        const refs = this.refs.get(id);
        if (refs) {
            const r = refs[0];
            const target = this.nodes.get(this.refTargets.get(id)![0])!;
            const res = r.resolution as string;
            const why =
                (r.reason as string | undefined) ?? (r.unresolved ? `unknown part ${String(r.unresolved)}` : "");
            if (res === "invalid" || res === "unresolved") return { kind: res, detail: why };
            if (res === "runtime") return { kind: "runtime", detail: why };
            if (res === "dynamic") return { kind: "dynamic", detail: why || "computed at run time" };
            if (target.type === "Step" || target.type === "Job")
                return ["outcome", "conclusion", "result"].includes(r.member as string)
                    ? {
                          kind: "status",
                          detail: `${String(r.member)} of ${target.type} ${target.name ?? ""} (set by the platform)`,
                      }
                    : {
                          kind: "aggregate",
                          detail: `the whole ${String(r.member ?? target.type)} object (members not followed)`,
                      };
            return { kind: "aggregate", detail: `the whole ${String(r.context)} context (members not followed)` };
        }
        if (n.language === "bash" && n.type !== "Interpolation") return this.shell(n, false);
        if (n.type === "ResourceVersion") return this.version(n, false);
        switch (n.type) {
            case "Script":
                return { kind: "constant", detail: "command text without expressions" };
            case "Literal":
                return { kind: "constant", detail: `literal ${n.value ?? "null"}` };
            case "FunctionCall":
                return { kind: "platform", detail: `${n.name}() (job status)` };
            case "RunnerVariable":
                return { kind: "platform", detail: `${n.name} (default environment variable set by the runner)` };
            case "ContextProperty":
            case "Context":
                return { kind: "platform", detail: `${n.name} (provided by ${String(p.provider)})` };
            case "Secret":
                return {
                    kind: "external",
                    detail: `secret ${n.name} (identity only; provided by ${String(p.provider)})`,
                };
            case "Variable":
                return { kind: "external", detail: `configuration variable ${n.name}` };
            case "ExternalReference":
                return { kind: "external", detail: `output ${n.name} of external ${String(p.of)}` };
            case "CallOutput":
                return p.provider === "command"
                    ? {
                          kind: "opaque-command",
                          detail: `output ${n.name} written, if at all, by an opaque command (GITHUB_OUTPUT)`,
                      }
                    : { kind: "unbound", detail: `output ${n.name}: no value bound` };
            case "Input":
                return {
                    kind: "caller",
                    detail: `input ${n.name}${p.trigger ? ` (${String(p.trigger)})` : ""}, supplied by whoever triggers or invokes it`,
                };
            case "ImplicitInput":
                return {
                    kind: "caller",
                    detail: `${String(p.context)}.${n.name} from the caller, not bound in this invocation context (e.g. a call without secrets: inherit, or an unknown caller)`,
                };
        }
        const def = this.nodes.get(this.declaredBy.get(id) ?? "");
        if (n.type === "Output" && def?.type === "Action" && def.props.using !== "composite")
            return {
                kind: "action-program",
                detail: `output ${n.name} of a ${String(def.props.using ?? "non-composite")} action, written by its program (not analysed)`,
            };
        if (this.holders.has(id))
            return {
                kind: "unmodelled",
                detail: `${n.type} ${n.name ?? ""}: its expressions give no modelled flow (an error, or not evaluated)`,
            };
        if (["EnvVar", "Argument", "DefaultValue", "Output", "MatrixVariable"].includes(n.type))
            return {
                kind: "constant",
                detail: `${n.type} ${JSON.stringify(n.name ?? n.value ?? "")} has a literal value`,
            };
        return { kind: "origin", detail: `no incoming flow into this ${n.type}` };
    }

    /** Where a value written to runner-managed state stops (no step reads this version), or where one read from it
     * starts (a file's content at job start, a file whose path is not static, literal record text). */
    private version(n: FlowNode, forward: boolean): Boundary {
        const p = n.props;
        const res = this.nodes.get(p.resource as string);
        const kind = res?.props.kind;
        if (kind === "artifact" || kind === "cache")
            return {
                kind,
                detail: `${kind} ${n.name ?? "(name not static)"}: content not modelled (${String(p.lifecycle)} lifecycle)`,
            };
        if (kind === "file") {
            const path = `${String(res!.props.base)} file ${n.name ?? "(path not static)"}`;
            if (p.content === "initial")
                return {
                    kind: "initial-file",
                    detail: `${path} at job start: ${p.snapshot ? `the repository file (${String(p.assumption)})` : String(p.reason)}`,
                };
            return forward
                ? { kind: "file-state", detail: `${path}: read by no later operation of its job` }
                : {
                      kind: "file-state",
                      detail: `${path}: ${String(p.reason ?? (p.content === "known" ? "written as literal text" : "content not known statically"))}`,
                  };
        }
        if (!forward)
            return p.content === "known"
                ? { kind: "constant", detail: `${n.name ?? "a record"}: written as literal text` }
                : { kind: "runner-state", detail: `${n.name ?? "a record"}: content not known statically` };
        if (p.dropped) return { kind: "dropped-record", detail: `${n.name}: ${String(p.reason)}` };
        if (res?.props.symbolic)
            return { kind: "unknown-record", detail: `a record whose name is not known statically (${String(kind)})` };
        if (kind === "summary") return { kind: "job-summary", detail: "written to the job summary (a sink)" };
        if (kind === "path") return { kind: "path-entry", detail: `${n.name} prepended to PATH for later steps` };
        return {
            kind: "runner-state",
            detail:
                kind === "state"
                    ? String(p.reason)
                    : `${String(kind)} ${n.name} after ${p.after === undefined ? "?" : "its step"}: read by no later step`,
        };
    }

    /** Bash nodes: where a value stops (forward) or comes from (backward). */
    private shell(n: FlowNode, forward: boolean): Boundary {
        const p = n.props;
        const owner = this.nodes.get(this.declaredBy.get(n.id) ?? "");
        if (forward) {
            switch (n.type) {
                case "ShellCommand":
                    return this.commandEnd(n, "argument or environment of");
                case "FileWrite":
                    return p.target
                        ? {
                              kind: "runner-file",
                              detail: `written to the ${this.nodes.get(p.target as string)?.name} file`,
                          }
                        : { kind: "file-write", detail: `written to file ${String(p.path ?? "(computed path)")}` };
                case "StandardStream":
                    if (owner?.type === "ShellProcess")
                        return { kind: "log", detail: `${String(p.stream)} of the script (the job log)` };
                    if (owner?.type === "ShellFunction")
                        return { kind: "uncalled", detail: `${String(p.stream)} of ${owner.name}(), bound by no call` };
                    if (owner?.type === "ShellCommand" && p.stream === "stdin")
                        return ["read", "mapfile", "readarray"].includes(owner.name ?? "")
                            ? { kind: "unread-variable", detail: `input of ${owner.name}: its variables are not read` }
                            : this.commandEnd(owner, "standard input of");
                    return { kind: "discarded", detail: `${String(p.stream)} not consumed (/dev/null or closed)` };
                case "TestClause":
                case "ArithmCmd":
                case "CaseClause":
                case "CStyleLoop":
                    return { kind: "condition", detail: `decides control flow (${n.type}); not a value` };
            }
            // Definitions (an assignment, a loop variable, `${X:=}`, an arithmetic assignment, a call's output).
            if (["Assign", "WordIter", "ParamExp", "BinaryArithm", "UnaryArithm", "CallOutput"].includes(n.type))
                return {
                    kind: "unread-variable",
                    detail: `${n.name ?? "a variable"} is not read by later shell code of this process (exported variables reach child processes)`,
                };
            return { kind: "unmodelled", detail: `no modelled consumer of this ${n.type}` };
        }
        switch (n.type) {
            case "ShellParameter":
                if (p.index === "?") return { kind: "status", detail: "$? (exit status of the last command)" };
                if (["$", "!", "-"].includes(p.index as string))
                    return { kind: "platform", detail: `${n.name} (set by the shell)` };
                return {
                    kind: "caller",
                    detail: `${n.name} from the invoker of ${owner?.name ?? "the script"}, not bound`,
                };
            case "FileRead":
                return { kind: "file-content", detail: `content of file ${String(p.path ?? "(computed path)")}` };
            case "StandardStream":
                return owner?.type === "ShellCommand" && p.stream === "stdout"
                    ? {
                          kind: "command-output",
                          detail: `output of ${owner.name ?? "a dynamic command"} (${String(owner.props.kind)})`,
                      }
                    : {
                          kind: "stdin",
                          detail: `${String(p.stream)} of ${owner?.type ?? "a process"} with no modelled input`,
                      };
            case "ImplicitInput":
                return {
                    kind: "caller",
                    detail: `${n.name} from the caller of ${owner?.type === "ShellProcess" ? "the sourced file" : (owner?.name ?? "the function")}, not bound in this context`,
                };
            case "EnvironmentEntry":
                return {
                    kind: "caller",
                    detail: `${n.name}: inherited environment of a process started outside the modelled graph`,
                };
            case "CallOutput":
                return { kind: "unbound", detail: `${n.name}: no assignment bound` };
        }
        if (n.name && (n.type === "ParamExp" || n.type === "Word")) {
            const writers = ((p.unknownEnvWriters as string[] | undefined) ?? []).map((s) => {
                const st = this.nodes.get(s);
                return `${st?.name ?? String(st?.props.id ?? "a step")} (line ${st?.line ?? "?"})`;
            });
            return {
                kind: "unknown-variable",
                detail: /\.ya?ml$/i.test(n.file ?? "")
                    ? `${n.name}: not declared in YAML env, not a runner variable, not written to GITHUB_ENV by an earlier step of the job that Espyal parses (opaque actions or unparsed programs may still set it)${writers.length ? `; earlier step(s) ${writers.join(", ")} write GITHUB_ENV records whose names are not static (may set it)` : ""}`
                    : `${n.name}: no definition in the script; its environment comes from where it is executed (not bound)`,
            };
        }
        return { kind: "constant", detail: "literal shell text" };
    }

    /** Where a value given to a shell command ends, by the command's kind and the file it runs (CALLS_SCRIPT). */
    private commandEnd(c: FlowNode, what: string): Boundary {
        const p = c.props;
        const name = c.name ?? "a dynamic command";
        const target = this.target(c.id);
        if (p.evaluates) return { kind: "eval", detail: `${what} ${name}: evaluated as shell code` };
        const unresolved = target?.type === "UnresolvedReference" ? String(target.props.reason) : null;
        if (unresolved !== null && p.kind !== "interpreter")
            return { kind: "unresolved-script", detail: `${what} ${name}: ${unresolved}` };
        switch (p.kind) {
            case "external":
                return { kind: "external-command", detail: `${what} ${name} (an external program, not analysed)` };
            case "interpreter":
                return {
                    kind: "unsupported-language",
                    detail: `${what} ${name}: ${String(p.language)} code ${target ? (unresolved === null ? `in repository file ${target.name}` : `in ${String(p.path)} (${unresolved})`) : "(inline or from stdin)"} is not analysed`,
                };
            case "dynamic":
                return { kind: "dynamic-command", detail: `${what} a command whose name is computed at run time` };
            case "script":
            case "source":
                if (target && !target.props.dialect)
                    return {
                        kind: "unsupported-dialect",
                        detail: `${what} ${name}: ${target.name} is ${String(target.props.shell)}, not bash or POSIX sh`,
                    };
                if (target?.props.parseError)
                    return { kind: "unparsed-script", detail: `${what} ${name}: ${target.name} has a syntax error` };
                return {
                    kind: "unread-argument",
                    detail: `${what} ${name}: not read by ${String(target?.name ?? p.path)}`,
                };
        }
        if (["test", "["].includes(name)) return { kind: "condition", detail: `${what} ${name}: a test, not a value` };
        return { kind: "builtin", detail: `${what} the shell builtin ${name} (no modelled effect on values)` };
    }
}

function push<T>(m: Map<string, T[]>, k: string, x: T) {
    const a = m.get(k);
    if (a) a.push(x);
    else m.set(k, [x]);
}
const LINKS = ["DECLARES", "CALLS_ACTION", "CALLS_WORKFLOW", "CALLS_SCRIPT", "BINDS_INPUT"];
const sig = (e: FlowEdge) => `${e.from}\0${e.to}\0${JSON.stringify(e.props)}`;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
