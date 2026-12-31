// Context-sensitive data-flow traversal over FLOWS_TO. The stored graph shares every definition between its invocations
// and labels call-entry / call-return edges with their site; this traversal is where invocation contexts are enforced:
// a state is (node, call string), entering pushes the site, returning must pop the same site (or, with an empty call
// string, returns to any caller: the value was reached inside the definition). An edge that crosses several nested
// invocations at once (runner state written in a shell file run by a composite action's step) lists them in `sites`,
// outermost first, ending with `site`: it pushes or pops them together. Cypher's variable-length paths cannot
// match calls with returns, so the FLOWS_TO edges are loaded and searched here (breadth-first: shortest paths first).
import { definesShellCode, jsEffect, mayWrite, shellEffect, type ShellOperation } from "./actions/effects.js";
import { MODELS, resolveAction } from "./actions/registry.js";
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
    endLine?: number | null;
    endCol?: number | null;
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
    // Additive filters for rule execution (Phase 8); absent, the search is unchanged.
    avoid?: string[]; // nodes never entered (a rule's barriers: exact cuts)
    maxCertainty?: FlowPath["certainty"]; // edges weaker than this are not followed
    summaries?: boolean; // false: edges an action summary contributed (`source: "summary"`) are not followed
    maxStates?: number; // stop the search when this many states are visited (reported in `incomplete`)
    witnesses?: boolean; // keep every predecessor of each state: the result lists other paths (`witnesses`)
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
    /** With `witnesses`: up to `max` paths to `node` with distinct node sequences, fewest hops first (the first is
     * the one `paths` has); `complete` unless a bound cut the list. Loop-free over states. */
    witnesses?: (node: string, max: number) => { paths: FlowPath[]; complete: boolean };
};

const RANK = { definite: 0, conditional: 1, possible: 2 } as const;
const WITNESS_POPS = 20_000; // partial paths a witness search may examine

export class FlowGraph {
    readonly nodes = new Map<string, FlowNode>();
    private readonly out = new Map<string, FlowEdge[]>();
    private readonly in = new Map<string, FlowEdge[]>();
    private readonly refs = new Map<string, Record<string, unknown>[]>(); // reference node -> REFERS_TO props
    private readonly refTargets = new Map<string, string[]>();
    private readonly owner = new Map<string, string>(); // Expression -> owner (HAS_EXPRESSION)
    private readonly holders = new Set<string>(); // nodes with expressions in their value (HAS_EXPRESSION sources)
    private readonly declaredBy = new Map<string, string>(); // declaration -> its declaring element (DECLARES)
    private readonly callee = new Map<string, string[]>(); // invocation site -> CALLS_ACTION / _WORKFLOW / _SCRIPT / CALLS targets
    private readonly bound = new Map<string, string[]>(); // Argument -> BINDS_INPUT targets
    private readonly configured = new Map<string, string[]>(); // command -> RESOLVES_TO targets (what its configuration runs)
    private readonly parts = new Map<string, string[]>(); // DECLARES / EXECUTES / CONTAINS targets (what an element runs)
    private readonly imports = new Map<string, string[]>(); // JavaScript import site -> IMPORTS target
    private ops: {
        shell: Map<string, FlowNode[]>;
        js: Map<string, FlowNode[]>;
        modulesOf: Map<string, string[]>;
        envCode: Map<string, { name: string | null; why: string }[]>; // YAML file -> env variables that may define code (B4)
        callers: Map<string, string[]>; // action file -> files of the steps calling an action defined in it
    } | null = null; // B12's operation index (lazy, operationIndex)

    constructor(
        nodes: FlowNode[],
        flows: FlowEdge[],
        refersTo: { from: string; to: string; props: Record<string, unknown> }[],
        hasExpression: { from: string; to: string }[],
        links: { rel: string; from: string; to: string }[] = [] // DECLARES, CALLS_*, CALLS, BINDS_INPUT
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
            if (l.rel === "DECLARES") {
                this.declaredBy.set(l.to, l.from);
                push(this.parts, l.from, l.to);
            } else if (l.rel === "EXECUTES" || l.rel === "CONTAINS") push(this.parts, l.from, l.to);
            else if (l.rel === "IMPORTS") push(this.imports, l.from, l.to);
            else if (l.rel === "BINDS_INPUT") push(this.bound, l.from, l.to);
            else if (l.rel === "RESOLVES_TO") push(this.configured, l.from, l.to);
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
            `MATCH (n:${NODE}) RETURN n.id AS id, n.layer AS layer, n.language AS language, n.type AS type, n.file AS file, n.line AS line, n.col AS col, n.endLine AS endLine, n.endCol AS endCol, n.name AS name, n.value AS value, n.props AS props`
        );
        const rel = (r: string) =>
            db.query(`MATCH (a:${NODE})-[e:${r}]->(b:${NODE}) RETURN a.id AS f, b.id AS t, e.key AS k, e.props AS p`);
        return new FlowGraph(
            nodes.map((n) => ({
                ...(n as Omit<FlowNode, "props" | "line" | "col">),
                line: num(n.line),
                col: num(n.col),
                endLine: num(n.endLine),
                endCol: num(n.endCol),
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
        const avoid = new Set(o.avoid);
        const weakest = RANK[o.maxCertainty ?? "possible"];
        const maxStates = o.maxStates ?? Infinity;
        let exhausted = false;

        type State = { node: string; stack: string[]; depth: number; prev: string | null; edge: PathEdge | null };
        const seen = new Map<string, State>();
        const parents = o.witnesses ? new Map<string, [string, PathEdge][]>() : null; // state key -> (prev, edge)
        const link = (k: string, prev: string, edge: () => PathEdge) => parents && push(parents, k, [prev, edge()]);
        const keyOf = (n: string, s: string[]) => `${n}|${s.join(",")}`;
        const queue: string[] = [];
        for (const s of [...starts].sort()) {
            const k = keyOf(s, context);
            if (seen.has(k)) continue;
            seen.set(k, { node: s, stack: context, depth: 0, prev: null, edge: null });
            queue.push(k);
        }
        const incomplete: TraceResult["incomplete"] = [];
        // A JavaScript call site (a frame pushed by entering a JavaScript function).
        const jsFrame = (site: string | undefined) => {
            const n = site === undefined ? undefined : this.nodes.get(site);
            return n?.language === "javascript" && n.layer === "ast";
        };
        const bounded = new Map<string, string>(); // state key -> the bound that stopped it
        const ends = new Map<string, string>(); // end node -> state key (first = shortest)
        for (let qi = 0; qi < queue.length && !exhausted; qi++) {
            const k = queue[qi];
            const st = seen.get(k)!;
            // A target is reached, and the value goes on: a target further along the same flow is reached too.
            if (targets?.has(st.node) && st.prev !== null && !ends.has(st.node)) ends.set(st.node, k);
            const edges = (forward ? this.out : this.in).get(st.node) ?? [];
            let moves = 0;
            const stop = (reason: string) => {
                incomplete.push({ node: st.node, context: st.stack, reason });
                if (!bounded.has(k)) bounded.set(k, reason);
            };
            for (const e of edges) {
                if (avoid.has(forward ? e.to : e.from)) continue;
                if (RANK[(e.props.certainty as FlowPath["certainty"]) ?? "definite"] > weakest) continue;
                if (o.summaries === false && e.props.source === "summary") continue;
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
                    // A JavaScript return with no JavaScript frame on top (the path started in the function's body,
                    // or came there through a module variable): its caller is not known, as with an empty string.
                    // Leaving (or, backward, entering) a process at a step / command site: the JavaScript calls inside
                    // that process on the path end with it (a runner record written in a function, the program's stdout
                    // written in a callback): their frames are dropped first.
                    if (!chain.some((x) => jsFrame(x)))
                        while (stack.length && jsFrame(stack.at(-1))) stack = stack.slice(0, -1);
                    const lost = !jsFrame(stack.at(-1)) && chain.every((x) => jsFrame(x));
                    const n = lost ? 0 : Math.min(stack.length, chain.length);
                    if (n && stack.slice(-n).some((x, i) => x !== chain[chain.length - n + i])) continue; // another invocation's binding: not on this path
                    unknownCaller = n < chain.length;
                    stack = stack.slice(0, stack.length - n);
                }
                // Arriving at a JavaScript module variable (one per process): the JavaScript calls on the path are
                // left (their frames dropped); invocations of the process itself (steps, commands) stay.
                if (e.props.hub && this.nodes.get(forward ? e.to : e.from)?.type === "Variable")
                    while (stack.length && jsFrame(stack.at(-1))) stack = stack.slice(0, -1);
                moves++;
                if (st.depth >= maxDepth) {
                    stop(`depth bound ${maxDepth} reached`);
                    moves = 0;
                    break;
                }
                const next = forward ? e.to : e.from;
                const nk = keyOf(next, stack);
                const pathEdge = () => {
                    const edge: PathEdge = { from: e.from, to: e.to, key: e.key, ...e.props };
                    if (unknownCaller) edge.unknownCaller = true;
                    // Into or out of a repository script: assumed to be in the runner's workspace as in the snapshot.
                    if (call && this.targets(site).some((t) => t.type === "File")) edge.workspace = "assumed-checkout";
                    return edge;
                };
                if (seen.has(nk)) {
                    link(nk, k, pathEdge);
                    continue;
                }
                if (seen.size >= maxStates) {
                    stop(`state budget ${maxStates} reached`);
                    exhausted = true;
                    break;
                }
                const edge = pathEdge();
                link(nk, k, () => edge);
                seen.set(nk, { node: next, stack, depth: st.depth + 1, prev: k, edge });
                queue.push(nk);
            }
            // Where the value stops in this context (a bound reached is an end too, reported as such). Backward, an
            // input reached without a caller is an origin even when defaults or known callers also flow into it: a
            // dispatcher, or a caller outside the repository, may supply it.
            // A JavaScript value whose inflows only select it (a file read's path, I2) has its own origin too (the file's
            // content): an end, while the trace also follows the selector.
            // Forward, a `${{ }}` site of embedded JavaScript is an end (its value becomes program text, Phase 7 GS8)
            // while the trace also follows the text into the value it lands in.
            const origin = forward
                ? !targets && this.spliced(st.node)
                : !targets &&
                  ((!st.stack.length && this.nodes.get(st.node)!.type === "Input") ||
                      this.selectedOnly(st.node) ||
                      this.partialOutput(st.node) ||
                      this.noReturn(st.node));
            if ((!moves || origin) && !targets && !ends.has(st.node)) ends.set(st.node, k);
        }

        // A path from states and the edges between them, in search order (the start first).
        const build = (keys: string[], edges: PathEdge[]): FlowPath => {
            const nodes = keys.map((x) => this.pathNode(seen.get(x)!.node, seen.get(x)!.stack));
            const last = keys.at(-1)!;
            if (!forward) {
                nodes.reverse();
                edges = [...edges].reverse();
            }
            const certainty = edges.reduce<FlowPath["certainty"]>((w, e) => {
                const c = (e.certainty as FlowPath["certainty"]) ?? "definite";
                return RANK[c] > RANK[w] ? c : w;
            }, "definite");
            return {
                nodes,
                edges,
                hops: edges.length,
                certainty,
                contextDependent: edges.some((e) => e.call !== undefined),
                end: bounded.has(last)
                    ? { kind: "bound", detail: bounded.get(last)! }
                    : this.boundary(seen.get(last)!.node, forward ? "forward" : "backward"),
            };
        };
        const paths: FlowPath[] = [];
        for (const k of ends.values()) {
            const keys: string[] = [];
            const edges: PathEdge[] = [];
            for (let x: string | null = k; x !== null; x = seen.get(x)!.prev) {
                keys.push(x);
                if (seen.get(x)!.edge) edges.push(seen.get(x)!.edge!);
            }
            paths.push(build(keys.reverse(), edges.reverse()));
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
            ...(parents && {
                witnesses: (node: string, max: number) => this.witnesses(seen, parents, build, node, max),
            }),
        };
    }

    /** Loop-free paths back from the states of `node` to the start, best first: the hops so far plus a state's BFS
     * depth (its exact distance from the start) never decreases along a search, so complete paths come out fewest
     * hops first. */
    private witnesses(
        seen: Map<string, { node: string; depth: number; prev: string | null }>,
        parents: Map<string, [string, PathEdge][]>,
        build: (keys: string[], edges: PathEdge[]) => FlowPath,
        node: string,
        max: number
    ): { paths: FlowPath[]; complete: boolean } {
        type Link = { k: string; via: PathEdge | null; next: Link | null; hops: number }; // `next`: toward the end
        const open: Link[][] = []; // by hops + depth
        const add = (l: Link) => (open[l.hops + seen.get(l.k)!.depth] ??= []).push(l);
        for (const [k, s] of seen) if (s.node === node && s.prev !== null) add({ k, via: null, next: null, hops: 0 });
        const paths: FlowPath[] = [];
        const distinct = new Set<string>();
        let pops = 0;
        for (let f = 0; f < open.length; f++)
            for (let i = 0; i < (open[f]?.length ?? 0); i++) {
                if (paths.length >= max || ++pops > WITNESS_POPS) return { paths, complete: false };
                const l = open[f][i];
                if (seen.get(l.k)!.prev === null) {
                    const keys: string[] = [];
                    const edges: PathEdge[] = [];
                    for (let x: Link | null = l; x; x = x.next) {
                        keys.push(x.k);
                        if (x.via) edges.push(x.via);
                    }
                    const p = build(keys, edges);
                    // The same nodes in other invocation contexts: the same witness to a query over node ids.
                    const sig = p.nodes.map((n) => n.id).join(" ");
                    if (!distinct.has(sig)) {
                        distinct.add(sig);
                        paths.push(p);
                    }
                    continue;
                }
                for (const [k, via] of parents.get(l.k) ?? []) {
                    let loop = false;
                    for (let x: Link | null = l; x && !loop; x = x.next) loop = x.k === k;
                    if (!loop) add({ k, via, next: l, hops: l.hops + 1 });
                }
            }
        return { paths, complete: true };
    }

    /** A JavaScript value with an origin of its own even when values flow in: a FileRead whose inflows only select
     * the file (its path: the content comes from the file, I2), and the environment read by computed name or as a
     * whole (`@`: bound inputs reach it, B16, but it holds every other variable too). */
    private selectedOnly(id: string): boolean {
        const n = this.nodes.get(id)!;
        if (n.language !== "javascript") return false;
        if (n.type === "EnvironmentEntry" && n.name === "@") return true;
        const ins = this.in.get(id);
        return n.type === "FileRead" && !!ins?.length && ins.every((e) => e.props.kind === "selector");
    }

    /** A github-script result a body completing without a return sets to a constant (GS5): an origin of its own,
     * while the trace also follows the returned values. */
    private noReturn(id: string): boolean {
        const n = this.nodes.get(id)!;
        return n.type === "FileWrite" && n.language === "javascript" && n.props.noReturn !== undefined;
    }

    /** A `${{ }}` site of embedded JavaScript (github-script): the expression's value is spliced into the source. */
    private spliced(id: string): boolean {
        const n = this.nodes.get(id)!;
        return n.type === "Interpolation" && n.language === "javascript";
    }

    /** An external output a summary fills from an input only possibly (checkout's ref, CO8; any transfer under a major
     * tag): it has an origin of its own (the platform's alternative), while the trace also follows the input. */
    private partialOutput(id: string): boolean {
        const n = this.nodes.get(id)!;
        const ins = this.in.get(id);
        return (
            n.type === "ExternalReference" &&
            !!n.props.model &&
            !!ins?.length &&
            ins.every((e) => e.props.certainty === "possible")
        );
    }

    /** An input or output identity of an external action (GitHub Actions): explained by its summary when one applies,
     * else as opaque (naming the verified versions when only the version is not modelled). */
    private externalMember(n: FlowNode, direction: "forward" | "backward"): Boundary | null {
        const p = n.props;
        if (n.language !== "github-actions" || (p.kind !== "input" && p.kind !== "output")) return null;
        const of = String(p.of);
        const am = p.model ? this.nodes.get(p.model as string) : undefined;
        if (!am) {
            const r = resolveAction(of);
            const version = r.resolution === "opaque" && r.known ? `; no summary for this version: ${r.reason}` : "";
            return direction === "forward"
                ? { kind: "external-input", detail: `input of external ${of} (no definition to follow${version})` }
                : { kind: "external", detail: `output ${n.name} of external ${of}${version}` };
        }
        const rules = (p.rule as string[]).join(", ") || String(p.manifest ?? "");
        const what = `${String(p.kind)} ${n.name} of ${of} (summary ${am.name})`;
        const line = p.possible ? "; not at every tag of the line" : "";
        if (p.declared === false && p.kind === "input")
            return {
                kind: "action-input",
                detail: `${what}: not declared by the summary; passed with a warning (${rules}), read by nothing the summary models`,
            };
        const model = MODELS.find((m) => m.action === am.props.action && m.version === am.props.version);
        if (p.declared === false && model?.embedded)
            return {
                kind: "action-output",
                detail: `${what}: not declared by the summary; set by the step's script through core.setOutput, if at all (${rules}): an analysed script's records reach the step's output directly`,
            };
        if (p.declared === false)
            return {
                kind: "action-output",
                detail: `${what}: not declared by the summary; written only by code it does not model, if at all${rules ? ` (${rules})` : ""}`,
            };
        if (direction === "forward" && p.kind === "output")
            return { kind: "unreferenced-output", detail: `${what} (${rules}) is not referenced in this invocation` };
        if (direction === "forward") {
            const to = model?.transfers.filter((t) => t.from.toLowerCase() === n.name!.toLowerCase()) ?? [];
            const reach = to.length
                ? `its value reaches output ${to.map((t) => `${t.to} (${t.rules.join(", ")})`).join(", ")}, which no step reads`
                : "no output carries its value";
            return { kind: "action-input", detail: `${what}: ${String(p.does)} (${rules}${line}); ${reach}` };
        }
        if (p.kind === "input")
            return {
                kind: "action-default",
                detail: `${what} is not passed in this invocation: ${p.default !== undefined ? `its default ${String(p.default)} applies (R2)` : p.fallback ? `the action uses ${String(p.fallback)} (${rules})` : "no default (empty)"}`,
            };
        return {
            kind: p.value === "platform" ? "platform" : "action-output",
            detail: `${what}: ${String(p.does)} (${rules}${line})`,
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
        if (n.language === "javascript") {
            const b = this.javascript(n, direction);
            if (b) return b;
        }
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
            if (n.type === "ExternalReference") {
                const b = this.externalMember(n, direction);
                if (b) return b;
                return {
                    kind: "external-input",
                    detail: `input of external ${String(p.of)} (no definition to follow)`,
                };
            }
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
            if (n.type === "CallOutput" && (p.provider === "command" || p.provider === "external"))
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
            // Phase 6: a JavaScript action whose entry module is analysed (binding.ts `program`) reads INPUT_<NAME>.
            // Reads by computed name are bound (binding.ts, B16); code the program runs that is not analysed may read it.
            if (def?.type === "Action" && def.props.program === "analysed" && n.type === "Input")
                return def.props.unanalysed
                    ? {
                          kind: "unanalysed-reader",
                          detail: `input ${n.name} of a ${String(def.props.using)} action: its analysed modules read no INPUT_ variable of this name, but code the program runs that is not analysed may (${(def.props.unanalysed as string[]).join(", ")})`,
                      }
                    : {
                          kind: "unused",
                          detail: `input ${n.name} of a ${String(def.props.using)} action: its analysed program reads no INPUT_ variable of this name, by name or computed`,
                      };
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
            case "File":
                return { kind: "file-content", detail: `repository file ${n.name}: ${String(p.notParsed ?? "data")}` };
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
                return (
                    this.externalMember(n, direction) ?? {
                        kind: "external",
                        detail:
                            p.of === undefined
                                ? `external ${String(p.kind)} ${n.name} (definition only)`
                                : `output ${n.name} of external ${String(p.of)}`,
                    }
                );
            case "CallOutput": {
                if (p.opaque !== false) {
                    return p.provider === "command"
                        ? {
                              kind: "opaque-command",
                              detail: `output ${n.name} written, if at all, by an opaque command (GITHUB_OUTPUT)`,
                          }
                        : { kind: "unbound", detail: `output ${n.name}: no value bound` };
                }
                // B12: literal record text is the value only when nothing else in the step may write a later record.
                const others = this.otherWriters(n);
                if (others.length)
                    return {
                        kind: "possible-writer",
                        detail: `output ${n.name}: written as literal text by the analysed program, but the step also runs code that may write it (GITHUB_OUTPUT): ${others.join(", ")}`,
                    };
                return {
                    kind: "constant",
                    detail: `output ${n.name}: written as literal text by the analysed program (GITHUB_OUTPUT)`,
                };
            }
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
        // Phase 6: the analysed program writes the step's output itself (GITHUB_OUTPUT records into its CallOutput).
        if (n.type === "Output" && def?.type === "Action" && def.props.program === "analysed")
            return {
                kind: "declared-output",
                detail: `output ${n.name} of a ${String(def.props.using)} action: a declaration; its analysed program writes the value (GITHUB_OUTPUT)`,
            };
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

    /** JavaScript nodes (Phase 6): where a value stops or comes from, when the generic explanation would not say. */
    private javascript(n: FlowNode, direction: "forward" | "backward"): Boundary | null {
        const p = n.props;
        const callees = () => this.targets(n.id);
        if (direction === "forward") {
            if (this.spliced(n.id))
                return {
                    kind: "source-text",
                    detail: `spliced into the JavaScript source of a github-script script (${String(p.placement)}) before it is parsed (GS8, R10)`,
                };
            if (this.out.get(n.id)?.length) return null;
            switch (n.type) {
                case "OpaqueCall":
                    return { kind: "unknown-call", detail: `argument of ${String(p.callee)}: ${String(p.reason)}` };
                case "StandardStream":
                    return {
                        kind: "log",
                        detail: `${String(p.stream)} of the process running ${n.file} (the job log, where no analysed invoker captures it)`,
                    };
                case "FileWrite":
                    return {
                        kind: "file-write",
                        detail: `written by ${String(p.api)} to file ${n.name ?? "(computed path)"}`,
                    };
                case "FileRead":
                    return { kind: "file-path", detail: `selects the file ${String(p.api)} reads` };
                case "ChildProcess":
                    return {
                        kind: "child-process",
                        detail: `given to the child process of ${String(p.api)} (its command is not parsed${p.shell ? "; run by a shell" : ""})`,
                    };
                case "Export":
                    return {
                        kind: "unimported-export",
                        detail: `export ${n.name} is not imported by an analysed module`,
                    };
                case "Parameter":
                    return { kind: "unread-parameter", detail: `parameter ${n.name ?? "(pattern)"} is not read` };
                case "VariableDeclarator":
                case "AssignmentExpression":
                case "UpdateExpression":
                case "ImportSpecifier":
                case "ImportDefaultSpecifier":
                case "ImportNamespaceSpecifier":
                case "Variable":
                    return { kind: "unread-definition", detail: `${n.type}: the value is not read by later code` };
            }
            if (n.type === "Identifier" && !this.refs.has(n.id))
                return { kind: "unread-definition", detail: `binding ${n.name}: the value is not read by later code` };
            return {
                kind: "discarded",
                detail: `${n.type}${n.name ? ` ${n.name}` : ""}: not used further (a condition, callee, statement result or value without modelled consumer)`,
            };
        }
        if (this.noReturn(n.id))
            return {
                kind: "constant",
                detail: `result of a github-script script whose body can complete without a return: ${String(n.props.noReturn)} (GS5)`,
            };
        if (this.in.get(n.id)?.length && !this.selectedOnly(n.id)) return null;
        switch (n.type) {
            case "ProcessArgument":
                if (p.index === "0") return { kind: "platform", detail: "argv[0]: the path of the node executable" };
                if (p.index === "1")
                    return { kind: "platform", detail: "argv[1]: the absolute path of the entry script" };
                if (p.actionArgv)
                    return {
                        kind: "no-arguments",
                        detail: `${n.name} of ${n.file}: the runner starts a JavaScript action as \`node <entry>\`, with no further arguments`,
                    };
                return {
                    kind: "caller",
                    detail: `${n.name} of the process running ${n.file}: no analysed invocation binds it`,
                };
            case "EnvironmentEntry":
                return n.name === "@"
                    ? {
                          kind: "dynamic",
                          detail: `the environment of the process running ${n.file}, read with a computed name or as a whole (not bound by name)`,
                      }
                    : {
                          kind: "caller",
                          detail: `${n.name}: inherited environment of the process running ${n.file}, not bound by an analysed invocation`,
                      };
            case "StandardStream":
                return {
                    kind: "stdin",
                    detail: `${String(p.stream)} of the process running ${n.file}, with no modelled input`,
                };
            case "FileRead":
                return {
                    kind: "file-content",
                    detail: `content read by ${String(p.api)} from file ${n.name ?? "(computed path)"}`,
                };
            case "File":
                return {
                    kind: "file-content",
                    detail: `repository file ${n.name}: ${String(p.parseError ? `syntax error: ${String(p.parseError)}` : (p.notParsed ?? "not parsed"))}`,
                };
            case "Global":
                return { kind: "global", detail: `${n.name}: Node.js global (its members are not modelled yet)` };
            case "UnresolvedReference":
                return { kind: "unresolved", detail: String(p.reason) };
            case "ExternalReference": {
                const k = this.runtime(n);
                if (k) return k;
                if (p.of === "wrapper")
                    return {
                        kind: "unmodelled-api",
                        detail: `${n.name}: what a github-script wrapper parameter gives (GS2), not modelled`,
                    };
                return { kind: "external", detail: `${String(p.of)} ${n.name} (outside the repository; not analysed)` };
            }
            case "Parameter":
                return { kind: "caller", detail: `parameter ${n.name ?? "(pattern)"}: no analysed call binds it` };
            case "Variable":
                return p.kind === "arguments"
                    ? { kind: "caller", detail: "arguments: no analysed call binds it" }
                    : { kind: "origin", detail: `variable ${n.name}` };
            case "Export":
                return { kind: "unbound-export", detail: `export ${n.name}: no value assigned` };
            case "ThisExpression":
                return { kind: "this", detail: "the receiver (`this`) is not modelled" };
            case "MetaProperty":
            case "Super":
                return { kind: "platform", detail: `${n.type} (provided by the runtime)` };
            case "CallExpression":
            case "OptionalCallExpression":
            case "NewExpression":
            case "TaggedTemplateExpression": {
                const ts = callees();
                // A modelled Node.js API first: its callbacks are Functions too.
                const api = ts.find((t) => t.type === "ExternalReference");
                const rt = api ? this.runtime(api) : null;
                if (rt) return rt;
                const fn = ts.find((t) => t.type === "Function");
                if (fn)
                    return n.type === "NewExpression"
                        ? {
                              kind: "new-object",
                              detail: `object constructed by ${fn.name ?? "a constructor"} (\`this\` is not modelled)`,
                          }
                        : { kind: "no-return", detail: `${fn.name ?? "the function"} returns no value (undefined)` };
                const t = ts[0];
                return {
                    kind: "unknown-call",
                    detail: t
                        ? `result of ${t.name ?? "an unresolved callee"}: ${String(t.props.reason ?? "external API without a model")}`
                        : "result of a call without explanation",
                };
            }
            case "ImportSpecifier":
            case "ImportDefaultSpecifier":
            case "ImportNamespaceSpecifier":
                return {
                    kind: "unresolved-import",
                    detail: `${n.name ?? "an imported name"}: not exported by the imported module`,
                };
            case "CatchClause":
                return { kind: "exception", detail: "caught exception (thrown by code not tracked)" };
            case "YieldExpression":
                return {
                    kind: "generator-input",
                    detail: "the value the generator's consumer passes to next() (not tracked)",
                };
        }
        if (n.type === "Identifier" && this.refs.has(n.id)) {
            const r = this.refs.get(n.id)![0];
            if (r.resolution === "dynamic") return { kind: "dynamic", detail: String(r.reason) };
            return {
                kind: "undefined",
                detail: `${n.name}: no definition reaches this read (undefined, or assigned where not tracked)`,
            };
        }
        if (n.type === "Identifier") {
            // A catch clause's parameter (or a name its pattern binds): its reads refer to the Variable it declares,
            // which has the binding's location.
            const declared = (this.out.get(n.id) ?? [])
                .flatMap((e) => this.refTargets.get(e.to) ?? [])
                .map((t) => this.nodes.get(t)!);
            if (
                declared.some(
                    (v) => v.type === "Variable" && v.props.kind === "catch" && v.line === n.line && v.col === n.col
                )
            )
                return {
                    kind: "exception",
                    detail: `${n.name}: the value thrown into this catch handler (by code in its try block, or code it calls)`,
                };
            // A binding written by a for-in/of head or a destructuring default without a value.
            return { kind: "origin", detail: `binding ${n.name} without an incoming value` };
        }
        if (/Literal$/.test(n.type) || n.type === "TemplateElement")
            return { kind: "constant", detail: `literal ${n.value ?? n.name ?? n.type}` };
        if (/Function|Class|ObjectMethod/.test(n.type)) return { kind: "function", detail: `a ${n.type} value` };
        return null;
    }

    /** What else in the step declaring CallOutput `co` may write GITHUB_OUTPUT records Espyal cannot see (B12): a
     * record of unknown name, and every operation of the step whose effect model (actions/effects.ts) may write the file
     * beyond the records Espyal parses: an unknown effect (an external program, code not analysed, eval, a dynamic
     * command, a builtin outside the dialect's table, a JavaScript child process or unknown call) or a write to a
     * computed path. Shell builtins of the parsed dialect write only through their redirections (parsed). Every
     * operation of the step counts, wherever it runs relative to the literal record (shortcut: no ordering against the
     * record's write). JavaScript modules are keyed by module identity (two github-script scripts share a YAML file). */
    private otherWriters(co: FlowNode): string[] {
        const out = new Set<string>();
        if (co.props.unknownWriters) out.add("a record whose name is not static");
        const at = (n: FlowNode, what: string) => `${what} (${n.file}:${n.line ?? "?"})`;
        const step = this.declaredBy.get(co.id) ?? "";
        const seen = new Set([step]);
        const queue: [string, "bash" | "posix"][] = [[step, "bash"]];
        const modules: string[] = [];
        const index = this.operationIndex();
        const environment = this.environmentCode(step);
        const defining = new Set<string>(); // what may define code for the step's shell commands
        const envFor = (dialect: "bash" | "posix") => {
            const why = environment.filter((x) => definesShellCode(x.name, dialect)).map((x) => x.why);
            why.forEach((w) => defining.add(w));
            return why.length ? why.join(", ") : null;
        };
        while (queue.length) {
            const [id, inherited] = queue.pop()!;
            const n = this.nodes.get(id);
            if (!n) continue;
            // The dialect of the shell code below: an inline script's, a shell file's.
            const dialect = n.props.dialect === "posix" || n.props.dialect === "bash" ? n.props.dialect : inherited;
            if (n.language === "javascript" && (n.type === "File" || n.type === "Module")) {
                for (const m of n.type === "Module" ? [n.id] : (index.modulesOf.get(n.file!) ?? []))
                    if (!modules.includes(m)) modules.push(m);
                continue;
            }
            // A shell file run or sourced by the step: its process (the file's top level).
            if (n.type === "File" && n.layer === "repository")
                for (const x of index.shell.get(n.file!) ?? [])
                    if (!seen.has(x.id)) queue.push([(seen.add(x.id), x.id), dialect]);
            if (n.type === "ShellCommand") {
                const p = n.props;
                const end = this.commandEnd(n, "");
                const effect = shellEffect({
                    name: n.name,
                    kind: p.kind as ShellOperation["kind"],
                    dialect,
                    evaluates: !!p.evaluates,
                    program: UNANALYSED.has(end.kind) ? { analysed: false, reason: end.detail } : { analysed: true },
                    viaBuiltin: !!p.viaBuiltin,
                    environment: envFor(dialect),
                });
                if (mayWrite(effect, "GITHUB_OUTPUT")) out.add(at(n, n.name ?? "a dynamic command"));
                if (p.preload) out.add(at(n, `modules node preloads (${(p.preload as string[]).join(", ")})`));
            }
            if (n.type === "FileWrite" && n.language === "bash" && !n.props.path && !n.props.target)
                out.add(at(n, "a write to a computed path"));
            for (const t of [this.parts, this.callee, this.configured].flatMap((m) => m.get(n.id) ?? []))
                if (!seen.has(t)) queue.push([(seen.add(t), t), dialect]);
        }
        if (defining.size) out.add(`shell code the environment may define (${[...defining].join(", ")})`);
        // The modules the program loads (its local import closure); loading code Espyal does not analyse (a package,
        // a module not found or named at run time) is an unknown effect (B3).
        for (let i = 0; i < modules.length; i++)
            for (const x of index.js.get(modules[i]) ?? []) {
                // Records Espyal parses (runner-file writes) are the step's known writes, not other writers.
                if (x.type !== "FileWrite" || x.props.base !== "runner-file") {
                    const effect = jsEffect(x);
                    if (mayWrite(effect, "GITHUB_OUTPUT"))
                        out.add(
                            at(
                                x,
                                x.type === "ChildProcess"
                                    ? `child process of ${String(x.props.api)}`
                                    : x.type === "FileWrite"
                                      ? `${String(x.props.api)} to a computed path`
                                      : `${String(x.props.callee)} (unknown call)`
                            )
                        );
                }
                for (const t of this.imports.get(x.id) ?? []) {
                    const m = this.nodes.get(t)!;
                    if (m.type === "Module") {
                        if (!modules.includes(m.id)) modules.push(m.id);
                        continue;
                    }
                    const load = jsEffect({
                        type: "Import",
                        props: {
                            specifier: m.props.specifier ?? m.name,
                            resolution: m.type === "ExternalReference" ? "external" : "unresolved",
                            reason: m.props.reason,
                        },
                    });
                    const what = m.props.specifier ?? m.name ?? "a module named at run time";
                    if (mayWrite(load, "GITHUB_OUTPUT")) out.add(at(x, `loads ${String(what)} (not analysed)`));
                }
            }
        return [...out].sort();
    }

    /** Shell file processes per repository file; per JavaScript Module, its operations (child processes, unknown calls,
     * file writes) and import sites; the Modules of each file. A JavaScript row belongs to the Module of its file whose
     * span contains it: embedded scripts' rows carry their YAML file (several scripts per file). */
    private operationIndex() {
        if (!this.ops) {
            const shell = new Map<string, FlowNode[]>();
            const js = new Map<string, FlowNode[]>();
            const modulesOf = new Map<string, string[]>();
            for (const n of this.nodes.values())
                if (n.type === "Module" && n.language === "javascript") push(modulesOf, n.file!, n.id);
            const pos = (n: FlowNode, end = false) =>
                (end ? (n.endLine ?? Infinity) : (n.line ?? -Infinity)) * 1e6 + (end ? (n.endCol ?? 0) : (n.col ?? 0));
            for (const n of this.nodes.values())
                if (n.type === "ShellProcess" && n.language === "bash") push(shell, n.file!, n);
                else if (
                    n.language === "javascript" &&
                    (["ChildProcess", "FileWrite", "OpaqueCall"].includes(n.type) || this.imports.has(n.id))
                ) {
                    const ms = modulesOf.get(n.file!) ?? [];
                    const m =
                        ms.length === 1
                            ? ms[0]
                            : ms.find((x) => {
                                  const mn = this.nodes.get(x)!;
                                  return pos(mn) <= pos(n) && pos(n) <= pos(mn, true);
                              });
                    if (m) push(js, m, n);
                }
            // B4: env: variables and GITHUB_ENV records (of such a name, or of a name that is not static) per file.
            const envCode = new Map<string, { name: string | null; why: string }[]>();
            const callers = new Map<string, string[]>();
            const at = (n: FlowNode) => `(${n.file}:${n.line ?? "?"})`;
            for (const n of this.nodes.values()) {
                const res = n.type === "ResourceVersion" ? this.nodes.get(n.props.resource as string) : undefined;
                const code = (name: string | null) => definesShellCode(name, "posix"); // the wider dialect
                if (n.type === "EnvVar" && n.language === "github-actions" && n.name !== null && code(n.name))
                    push(envCode, n.file!, { name: n.name, why: `${n.name} in env: ${at(n)}` });
                else if (res?.props.kind === "env" && !n.props.dropped && code(n.name))
                    push(envCode, n.file!, {
                        name: n.name,
                        why: `a GITHUB_ENV record ${n.name === null ? "whose name is not static" : `of ${n.name}`} ${at(n)}`,
                    });
            }
            for (const [site, ts] of this.callee)
                for (const t of ts) {
                    const a = this.nodes.get(t);
                    if (a?.type === "Action" && this.nodes.get(site)?.type === "Step")
                        push(callers, a.file!, this.nodes.get(site)!.file!);
                }
            this.ops = { shell, js, modulesOf, envCode, callers };
        }
        return this.ops;
    }

    /** B4: why the shell code a step runs may start with functions or a startup file from its environment: a variable
     * of ENVIRONMENT_CODE in an env: or a GITHUB_ENV record of the step's workflow file, or (a composite action's step)
     * of a file calling the action; null: none. shortcut: per file and regardless of step order (any job, any step);
     * upgrade to the runner state's per-step env versions if this makes builtins unknown where they need not be. */
    private environmentCode(step: string): { name: string | null; why: string }[] {
        const { envCode, callers } = this.operationIndex();
        const files = [this.nodes.get(step)?.file ?? ""];
        for (let i = 0; i < files.length; i++)
            for (const f of callers.get(files[i]) ?? []) if (!files.includes(f)) files.push(f);
        return files.flatMap((f) => envCode.get(f) ?? []);
    }

    /** Node.js APIs whose values come from the machine, the process or a child process (node-models.ts): no inflow. */
    private runtime(t: FlowNode): Boundary | null {
        const p = t.props;
        const spec = String(p.specifier ?? "").replace(/^node:/, "");
        if (p.of === "module" && spec === "os")
            return { kind: "platform", detail: `${t.name}: a fact about the machine (Node.js os module)` };
        if (p.of === "module" && (spec === "child_process" || spec === "@actions/exec"))
            return { kind: "child-process", detail: `output of the child process of ${t.name} (not analysed)` };
        if (p.of === "global" && p.name === "process" && p.member === "cwd")
            return { kind: "working-directory", detail: "process.cwd(): the working directory of the process" };
        return null;
    }

    /** Where a value written to runner-managed state stops (no step reads this version), or where one read from it
     * starts (a file's content at job start, a file whose path is not static, literal record text). */
    private version(n: FlowNode, forward: boolean): Boundary {
        const p = n.props;
        const res = this.nodes.get(p.resource as string);
        const kind = res?.props.kind;
        const rules = Array.isArray(p.rule) ? ` (${(p.rule as string[]).join(", ")})` : "";
        // Phase 7 action summaries: an artifact or cache entry outside the analysed workflows, one no saved entry is
        // comparable with, a checkout's tree (the snapshot, or another revision).
        if (p.origin === "external")
            return {
                kind: "artifact-external",
                detail: `artifact ${n.name ?? "(name not static)"}: ${String(p.reason)}; its content is not known${rules}`,
            };
        if (p.origin === "cache-unknown")
            return {
                kind: "cache-unknown",
                detail: `cache entry for key ${n.name ?? "(not static)"}: ${String(p.reason)}; the restored content is not known${rules}`,
            };
        if (kind === "checkout") {
            const what = `checkout into ${n.name ?? "(path not static)"} (line ${n.line ?? "?"})`;
            return p.snapshot === "assumed"
                ? {
                      kind: "checkout",
                      detail: `${what}: the triggering commit of the workflow repository, assumed to be the analysed snapshot${rules}`,
                  }
                : {
                      kind: "not-snapshot",
                      detail: `${what}: ${String(p.repository ?? "the workflow repository")} at ${String(p.ref ?? "its default branch")} (${String(p.revision)}), not the analysed snapshot${rules}`,
                  };
        }
        if (kind === "artifact" || kind === "cache")
            return {
                kind,
                detail:
                    p.source === "summary"
                        ? `${kind} ${n.name ?? "(name not static)"}: ${forward ? `read by no analysed ${kind === "artifact" ? "download" : "restore"}` : "no analysed file content reaches it"} (${String(p.lifecycle)} lifecycle${rules ? `;${rules.slice(1, -1)}` : ""})`
                        : `${kind} ${n.name ?? "(name not static)"}: content not modelled (${String(p.lifecycle)} lifecycle)`,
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
        // `node f.js` and node-shebang files run JavaScript, which Phase 6 analyses (bound as a program).
        const node = p.kind === "interpreter" && ["node", "nodejs"].includes(String(p.language));
        if (unresolved !== null && (p.kind !== "interpreter" || node))
            return { kind: "unresolved-script", detail: `${what} ${name}: ${unresolved}` };
        // A JavaScript source of the repository (the JS frontend's File, with its module-system decision).
        const js = target?.type === "File" && target.language === "javascript" && "sourceType" in target.props;
        if (js && (node || p.kind === "script")) {
            const tp = target!.props;
            if (tp.parseError)
                return { kind: "unparsed-script", detail: `${what} ${name}: ${target!.name} has a syntax error` };
            if (tp.notParsed)
                return {
                    kind: "unparsed-script",
                    detail: `${what} ${name}: ${target!.name} is not parsed (${String(tp.notParsed)})`,
                };
            // I4: modules node preloads (--require / --import) run in the same process but are not bound.
            if (p.preload)
                return {
                    kind: "unanalysed-preload",
                    detail: `${what} ${name}: not read by ${target!.name}; the modules node preloads into its process (${(p.preload as string[]).join(", ")}) are not analysed with it`,
                };
            return { kind: "unread-argument", detail: `${what} ${name}: not read by ${target!.name}` };
        }
        switch (p.kind) {
            case "external": {
                const runs = (this.configured.get(c.id) ?? []).map((t) => this.nodes.get(t)!);
                const open = runs.find((t) => t.type === "UnresolvedReference");
                const why = open
                    ? `an external program; what it runs is not resolved: ${String(open.props.reason)}`
                    : runs.length
                      ? "an external program; not read by the commands its configuration defines"
                      : "an external program, not analysed";
                return { kind: "external-command", detail: `${what} ${name} (${why})` };
            }
            case "interpreter":
                if (p.code)
                    return {
                        kind: "unsupported-language",
                        detail: `${what} ${name}: ${String(p.code)} is not analysed`,
                    };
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
const LINKS = [
    "DECLARES",
    "CALLS_ACTION",
    "CALLS_WORKFLOW",
    "CALLS_SCRIPT",
    "RESOLVES_TO",
    "BINDS_INPUT",
    "CALLS",
    "EXECUTES",
    "CONTAINS",
    "IMPORTS",
];
/** Command ends (commandEnd) of code Espyal does not analyse: it may write any runner file record. */
const UNANALYSED = new Set([
    "eval",
    "unresolved-script",
    "unparsed-script",
    "external-command",
    "unsupported-language",
    "dynamic-command",
    "unsupported-dialect",
]);
const sig = (e: FlowEdge) => `${e.from}\0${e.to}\0${JSON.stringify(e.props)}`;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
