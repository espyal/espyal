// JavaScript data flow (Phase 6, Stage 4) over the semantic layer (semantics.ts). Nothing is run. Adds:
//   - READS / WRITES `{access: <Identifier>}`. The operation (the edge's source) is the reference Identifier's parent
//     AST node for reads (the CallExpression, BinaryExpression, MemberExpression … that uses the value); for writes the
//     VariableDeclarator, AssignmentExpression, UpdateExpression, for-in/of statement, ImportDeclaration, CatchClause,
//     function (parameters), FunctionDeclaration / ClassDeclaration (their names). The target is the REFERS_TO target
//     (a Variable, Global or UnresolvedReference).
//   - FLOWS_TO `{kind, certainty, via, …}` value -> value: operands into operations (expression transfer table below),
//     definitions into the reading Identifiers (REACHES), arguments into Parameters (`call: enter`) and returned values
//     into the call (`call: exit`), both with `site` = the call's AST id, module values through Export nodes (EXPORT,
//     IMPORT; no site: modules are definitions, evaluated once).
//   - CALLS from every call (CallExpression, OptionalCallExpression, NewExpression, TaggedTemplateExpression): to the
//     Functions its callee may be (`certainty: possible` with several, or through a parameter), to the ExternalReference
//     of a global / imported API or builtin method (`model: true` when a model handled it), or to an
//     UnresolvedReference with the reason. Unknown calls get an OpaqueCall (DERIVED_FROM the call) receiving the
//     arguments and receiver (`channel: argument | receiver`); their result has no inflow.
// Reaching definitions per body (the module top level, each function, static block and class field initializer):
// a state variable -> definitions, killed by a later definition, unions at branch merges (a definition missing on one
// path adds "undefined", so the read becomes `possible`), loops to a bounded fixed point (an enclosing loop's later
// iterations restart an inner loop from its last head state), try blocks (every definition made in the block may reach
// the handler and the finalizer). States are persistent maps, so copies and merges cost what changed. Variables of an
// enclosing body (closures, module variables read in functions) are shared by the bodies: every definition flows into
// the Variable node (`call: exit` with the call sites of the functions between the definition and the variable's body)
// and the Variable into each read in another body (`call: enter` with the sites down to the read), `possible` except a
// single definition of a module-level const / import / function / class (definite). A function's variable read by a
// closure is possible: the closure may run in another invocation of the function than the one that created it (a
// returned closure shares one environment across the factory's calls: a documented over-approximation, I1). Definitions
// made in another body also reach reads in the variable's own body (`call: exit`), and their shapes count for calls
// through the variable (B2). Without known call sites a flow is unsited. Field sensitivity: an object / array
// literal's static keys (and a module namespace's exports) are tracked per variable while the object is only used
// through property reads and static property writes on that variable; any other use of the object as a whole
// (aliasing, passing, returning, a method storing into `this`, a mutating builtin, a use in another body) forgets the
// fields (whole-object `member` reads), and every store also flows into the object / array literals and `new`
// expressions the target may be (`objs`, possible: stores through aliases and `this` reach every holder). Summaries
// (functions passed as arguments, returned / exported / closure values' shapes, foreign definitions, escaped objects,
// functions storing into `this`) are recomputed in passes until stable; only the graph of a final pass over the stable
// summaries is emitted. Expressions nested deeper than EXPR_DEPTH are taken conservatively (JS_ANALYSIS_LIMIT).
import type { Graph, Loc } from "../graph.js";
import type { FlowKind } from "../gha/dataflow.js";
import { nodeId, type Rel } from "../schema.js";
import { LANGUAGE, type JsFileResult, type JsNode } from "./frontend.js";
import {
    builtinModels,
    METHODS,
    WRAPPER_APIS,
    methodOf,
    type ApiRef,
    type Def,
    type Fields,
    type FlowProps,
    type ModelApi,
    type ModelRegistry,
    type Shape,
    type Transfer,
} from "./models.js";
import {
    FUNCTION_TYPES,
    isDynamic,
    isMember,
    isRequire,
    linkModules,
    locOf,
    memberKey,
    moduleSemantics,
    propertyKey,
    summaryOf,
    type Export,
    type Fn,
    type ImportSite,
    type JsModule,
    type Ref,
    type Variable,
} from "./semantics.js";
import { defaultResolver, type Resolver } from "./resolve.js";

const LOOP_LIMIT = 16; // iterations of one loop's fixed point
const PASS_LIMIT = 8; // passes until summaries are stable
const SITE_LIMIT = 16; // invocation-site combinations of one closure flow
const FOREIGN_DIRECT = 8; // definitions from other bodies flowing straight into a variable's own-body reads
// Expression nesting analysed recursively (B13). Deeper parts (generated code: thousand-link method chains) are taken
// conservatively without recursion (see cut()); left-nested binary / logical chains are walked iteratively anyway.
const EXPR_DEPTH = 400;
const CONST_LIKE = new Set(["const", "import", "function", "class"]);
const COMPARISON = new Set(["==", "!=", "===", "!==", "<", ">", "<=", ">=", "instanceof", "in"]);
const LITERALS = new Set([
    "StringLiteral",
    "NumericLiteral",
    "BooleanLiteral",
    "NullLiteral",
    "RegExpLiteral",
    "BigIntLiteral",
    "DecimalLiteral",
]);
const CALLS = new Set(["CallExpression", "OptionalCallExpression", "NewExpression", "TaggedTemplateExpression"]);
const UNDEF: Def = { id: "\0undefined", kind: "value", value: false, shape: {} };

type Val = { id: string; shape: Shape };
type Arg = { val: Val; ast: JsNode; spread: boolean };
/** A deferred flow into `to`: from definitions (with the body each was made in, for invocation sites). */
type Item = { id: string; kind: FlowKind; via: string; certainty?: "possible"; body?: JsNode; value: boolean };
type Entry = {
    to: string;
    body: JsNode;
    items: Map<string, Item>;
    v: Variable | null;
    captured: boolean;
    possible: boolean;
};
type Ctx = {
    m: JsModule;
    body: JsNode;
    fn: Fn | null;
    targets: { kind: "loop" | "switch" | "label"; labels: string[]; breaks: St[]; continues: St[] }[];
    tries: { throws: Val[]; defs: Map<string, Def[]> }[]; // enclosing try blocks: thrown values, definitions made
    labels: string[]; // labels of the statement being entered
};
type Summary = {
    vars: Map<string, Shape>; // captured variables: all definitions' shape
    params: Map<string, Fn[] | null>; // Parameter -> the functions every known call passes (null: something else)
    rets: Map<string, Shape>; // Function -> returned values' shape (no fields: they would bypass the call's site)
    exports: Map<string, Shape>;
    foreign: Map<string, Shape>; // captured variables: the shape of definitions made outside their own body
    escaped: Set<string>; // variables whose object is used as a whole (aliased, passed, mutated) in another body
};

/** A variable's reaching definitions and its known fields at one program point. */
type Slot = { defs: Def[]; fields: Fields | undefined };
/** Frozen changes shared by every state copied from it (copies are cheap: branches share their common past). */
type Layer = { up: Layer | null; own: Map<string, Slot>; depth: number };
const FLATTEN_DEPTH = 24; // layers before a state's history is flattened into one map (lookups stay short)

/** Reaching-definition state of a body: a persistent map (layers + own changes). Copy and merge cost what changed
 * since the states' common layer, not the number of variables (a long body has thousands). */
class St {
    private up: Layer | null = null;
    private own = new Map<string, Slot>();
    dead = false;
    get(v: string): Slot | undefined {
        const x = this.own.get(v);
        if (x) return x;
        for (let l = this.up; l; l = l.up) {
            const y = l.own.get(v);
            if (y) return y;
        }
        return undefined;
    }
    defs(v: string) {
        return this.get(v)?.defs;
    }
    fields(v: string) {
        return this.get(v)?.fields;
    }
    set(v: string, defs: Def[], fields: Fields | undefined) {
        this.own.set(v, { defs, fields });
    }
    private freeze(): Layer | null {
        if (this.own.size) {
            this.up = { up: this.up, own: this.own, depth: (this.up?.depth ?? 0) + 1 };
            this.own = new Map();
            if (this.up.depth > FLATTEN_DEPTH) this.up = flatten(this.up);
        }
        return this.up;
    }
    copy() {
        const s = new St();
        s.up = this.freeze();
        s.dead = this.dead;
        return s;
    }
    replace(o: St) {
        this.up = o.freeze();
        this.own = new Map();
        this.dead = o.dead;
    }
    /** Names that may differ between states: those changed above their common layer (every name without one). */
    private static changed(all: St[]): { base: Layer | null; names: Set<string> } {
        const tops = all.map((s) => s.freeze());
        const others = tops.slice(1).map((t) => {
            const seen = new Set<Layer>();
            for (let l = t; l; l = l.up) seen.add(l);
            return seen;
        });
        let base: Layer | null = null;
        for (let l = tops[0]; l && !base; l = l.up) if (others.every((o) => o.has(l))) base = l;
        const names = new Set<string>();
        for (const t of tops) for (let l = t; l && l !== base; l = l.up) for (const k of l.own.keys()) names.add(k);
        return { base, names };
    }
    static merge(...all: St[]): St {
        const live = all.filter((s) => !s.dead);
        if (!live.length) {
            const s = all[0].copy();
            s.dead = true;
            return s;
        }
        if (live.length === 1) return live[0].copy();
        const { base, names } = St.changed(live);
        const out = new St();
        out.up = base;
        for (const v of names) {
            const ds = new Map<string, Def>();
            const slots = live.map((s) => s.get(v));
            for (const x of slots) for (const d of x?.defs ?? [UNDEF]) ds.set(`${d.id}\0${d.kind}`, d);
            out.own.set(v, { defs: [...ds.values()], fields: mergeFields(slots.map((x) => x?.fields)) });
        }
        return out;
    }
    /** Same definitions and fields for every variable (a loop's fixed point). */
    static same(a: St, b: St): boolean {
        for (const v of St.changed([a, b]).names) if (slotSig(a.get(v)) !== slotSig(b.get(v))) return false;
        return true;
    }
}
function flatten(top: Layer): Layer {
    const layers: Layer[] = [];
    for (let l: Layer | null = top; l; l = l.up) layers.push(l);
    const own = new Map<string, Slot>();
    for (let i = layers.length - 1; i >= 0; i--) for (const [k, x] of layers[i].own) own.set(k, x);
    return { up: null, own, depth: 1 };
}
const slotSig = (x: Slot | undefined) =>
    x ? `${x.defs.map((d) => d.id + d.kind).sort()}:${fieldSig(x.fields)}` : "\0none";
// Field definitions with the functions / API they are (what a later pass resolves through them).
const fieldSig = (f: Fields | undefined) =>
    f
        ? [...f]
              .map(
                  ([k, ds]) =>
                      `${k}=${ds.map((d) => `${d.id}:${d.shape.fns?.map((x) => x.id).sort() ?? ""}:${JSON.stringify(d.shape.ext ?? "")}`).sort()}`
              )
              .sort()
              .join(",")
        : "-";
function mergeFields(fs: (Fields | undefined)[]): Fields | undefined {
    if (!fs.length || fs.some((f) => !f)) return undefined;
    const out: Fields = new Map();
    for (const k of fs[0]!.keys()) {
        if (!fs.every((f) => f!.has(k))) continue;
        const ds = new Map<string, Def>();
        for (const f of fs) for (const d of f!.get(k)!) ds.set(d.id, d);
        out.set(k, [...ds.values()]);
    }
    return out;
}
/** The shape of a value that may be any of `shapes`: functions only if all are known functions, fields only the keys
 * all have, the API and class only if all agree. */
export function mergeShapes(shapes: Shape[], fields = true): Shape {
    if (!shapes.length) return {};
    if (shapes.length === 1) return fields ? shapes[0] : { ...shapes[0], fields: undefined };
    const out: Shape = {};
    if (shapes.every((s) => s.fns))
        out.fns = [...new Map(shapes.flatMap((s) => s.fns!).map((f) => [f.id, f])).values()];
    const e = shapes[0].ext && JSON.stringify(shapes[0].ext);
    if (e && shapes.every((s) => s.ext && JSON.stringify(s.ext) === e)) out.ext = shapes[0].ext;
    if (shapes[0].cls && shapes.every((s) => s.cls?.ast === shapes[0].cls!.ast)) out.cls = shapes[0].cls;
    if (fields) out.fields = mergeFields(shapes.map((s) => s.fields));
    const objs = [...new Set(shapes.flatMap((s) => s.objs ?? []))];
    if (objs.length) out.objs = objs;
    if (shapes[0].prim && shapes.every((s) => s.prim === shapes[0].prim)) out.prim = shapes[0].prim;
    return out;
}
const noFields = (s: Shape): Shape => ({ fns: s.fns, ext: s.ext, cls: s.cls, objs: s.objs, prim: s.prim });
const shapeSig = (s: Shape | undefined) =>
    s
        ? JSON.stringify([
              s.fns?.map((f) => f.id).sort() ?? null,
              s.ext ?? null,
              s.cls?.ast.id ?? null,
              fieldSig(s.fields),
              s.objs?.toSorted() ?? null,
              s.prim ?? null,
          ])
        : "";
/** A part read out of a value: `value` / `store` / `select` become `member`; computed kinds stay. */
const part = (k: FlowKind): FlowKind => (k === "value" || k === "store" || k === "select" ? "member" : k);

export type JsFlowResult = { passes: number; stable: boolean };

/** Data flow of every module (after moduleSemantics and linkModules). */
export function javascriptDataflow(
    g: Graph,
    modules: JsModule[],
    models: ModelRegistry = builtinModels()
): JsFlowResult {
    let prev: Summary = {
        vars: new Map(),
        params: new Map(),
        rets: new Map(),
        exports: new Map(),
        foreign: new Map(),
        escaped: new Set(),
    };
    const index = indexModules(modules);
    let sig = "";
    for (let pass = 1; ; pass++) {
        // Passes compute summaries only; the graph is emitted by one more pass from the same input as the last one
        // (deterministic: the same flows a full last pass would give), so earlier passes skip all emission.
        const next = new Pass(g, modules, models, prev, index, false).run();
        const s = summarySig(next);
        if (s === sig || pass >= PASS_LIMIT) {
            const p = new Pass(g, modules, models, prev, index, true);
            p.run();
            if (s !== sig)
                for (const m of modules)
                    p.limit(m, `function and module summaries not stable after ${PASS_LIMIT} passes (last pass kept)`);
            p.commit();
            return { passes: pass, stable: s === sig };
        }
        prev = next;
        sig = s;
    }
}

type Index = {
    children: Map<string, JsNode[]>;
    parentBody: Map<string, JsNode | null>; // body -> the body it is nested in
    fns: Map<string, Fn>;
    byFile: Map<string, JsModule>;
    envWrites: Set<string>; // process.env names written anywhere (`@`: a computed name, or the whole object)
    bodies: Map<JsModule, JsNode[]>; // each module's bodies, its Program first
    usesThis: Set<string>; // Functions whose own `this` is used (in their body or a nested arrow function)
    cyclic: Set<string>; // require() sites whose target module imports the requiring module back (B19)
};
/** Lookups shared by every pass. */
function indexModules(modules: JsModule[]): Index {
    const ix: Index = {
        children: new Map(),
        parentBody: new Map(),
        fns: new Map(),
        byFile: new Map(),
        envWrites: new Set(),
        bodies: new Map(),
        usesThis: new Set(),
        cyclic: new Set(),
    };
    for (const m of modules) {
        ix.byFile.set(m.file, m);
        ix.bodies.set(m, [m.root, ...m.result.nodes.filter((n) => n !== m.root && m.bodyOf.get(n.id) === n)]);
        for (const [k, f] of m.functions) ix.fns.set(k, f);
        for (const n of m.result.nodes) {
            const p = n.parent;
            const target =
                (p?.type === "AssignmentExpression" && n.key === "left") ||
                (p?.type === "UpdateExpression" && n.key === "argument") ||
                (p?.type === "UnaryExpression" && p.native.operator === "delete");
            if (target && isMember(n)) {
                const e = envWrite(m, n);
                if (e !== null) ix.envWrites.add(e);
                else if (isProcess(m, m.kid(n, "object")) && memberKey(m, n) === "env") ix.envWrites.add("@");
            }
            if (n.parent) {
                const a = ix.children.get(n.parent.id);
                if (a) a.push(n);
                else ix.children.set(n.parent.id, [n]);
            }
            if (m.bodyOf.get(n.id) === n) ix.parentBody.set(n.id, n.parent ? m.bodyOf.get(n.parent.id)! : null);
        }
    }
    for (const m of modules)
        for (const n of m.result.nodes) {
            if (n.type !== "ThisExpression") continue;
            for (let b: JsNode | null = m.bodyOf.get(n.id) ?? null; b; b = ix.parentBody.get(b.id) ?? null) {
                const f = ix.fns.get(b.id);
                if (!f) break;
                if (f.ast.type === "ArrowFunctionExpression") continue;
                ix.usesThis.add(f.id);
                break;
            }
        }
    // B19: a require() whose target reaches the requiring module back through imports (a cycle).
    const reach = new Map<JsModule, Set<JsModule>>();
    const closure = (m: JsModule) => {
        let r = reach.get(m);
        if (r) return r;
        reach.set(m, (r = new Set()));
        const queue = [m];
        while (queue.length)
            for (const s of queue.pop()!.imports.values())
                if (s.module && !r.has(s.module)) {
                    r.add(s.module);
                    queue.push(s.module);
                }
        return r;
    };
    for (const m of modules)
        for (const s of m.imports.values())
            if (s.kind === "require" && s.module && closure(s.module).has(m)) ix.cyclic.add(s.ast.id);
    return ix;
}

function summarySig(s: Summary): string {
    const m = (x: Map<string, Shape>) =>
        [...x]
            .map(([k, v]) => `${k}=${shapeSig(v)}`)
            .sort()
            .join(";");
    const p = [...s.params]
        .map(([k, v]) => `${k}=${v ? v.map((f) => f.id).sort() : "null"}`)
        .sort()
        .join(";");
    return [m(s.vars), p, m(s.rets), m(s.exports), m(s.foreign), [...s.escaped].sort().join(",")].join("\n");
}

type NodeInit = Parameters<Graph["addNode"]>[0];
type EdgeInit = { rel: Rel; from: string; to: string; key?: string; idx?: number; props?: Record<string, unknown> };

class Pass {
    private readonly nodes = new Map<string, NodeInit>();
    private readonly edges = new Map<string, EdgeInit>();
    private readonly reads = new Map<string, Entry>();
    private readonly allDefs = new Map<string, Map<string, Def>>();
    private readonly sites = new Map<string, Set<string>>(); // Function -> call sites (this pass)
    private readonly params = new Map<string, Fn[] | null>();
    private readonly rets = new Map<string, Shape[]>();
    private readonly exportVals = new Map<string, { shape: Shape; top: boolean }[]>();
    private readonly limited = new Set<string>();
    // Each loop's head state when its fixed point was last reached: an enclosing loop's next iteration starts the inner
    // loop from it (definitions only grow), so it is stable after one more iteration instead of re-iterating from
    // scratch (nested loops cost linear, not exponential, in the nesting depth).
    private readonly heads = new Map<string, St>();
    private readonly escaping = new Set<string>(); // Summary.escaped of this pass
    // `this.k = v` stores per function (the `this` owner: the nearest non-arrow function) and the calls giving `this`
    // a known object (a method call on an object literal / constructed value, `new`): flushed in finishThis().
    private readonly thisStores = new Map<string, { id: string; body: JsNode }[]>();
    private readonly thisCalls: { site: string; fns: Fn[]; objs: string[] }[] = [];
    private readonly yields = new Map<string, string[]>(); // generator Function -> yielded values
    private readonly genCalls: { site: string; f: Fn }[] = [];
    // Process nodes (models' declare: per module, outside every function) and flows between them and function bodies,
    // sited once every call site of the pass is known (finishSited).
    private readonly declared = new Set<string>();
    private readonly sited: { from: string; to: string; p: FlowProps; d: JsNode; r: JsNode }[] = [];
    private readonly children: Map<string, JsNode[]>;
    private readonly parentBody: Map<string, JsNode | null>;
    private readonly fns: Map<string, Fn>; // function AST id -> Function
    private readonly byFile: Map<string, JsModule>;
    private readonly envWrites: Set<string>;
    private readonly bodies: Map<JsModule, JsNode[]>;
    private readonly usesThis: Set<string>;
    private readonly cyclic: Set<string>;

    constructor(
        private readonly g: Graph,
        private readonly modules: JsModule[],
        private readonly models: ModelRegistry,
        private readonly prev: Summary,
        index: Index,
        private readonly emit: boolean
    ) {
        ({
            children: this.children,
            parentBody: this.parentBody,
            fns: this.fns,
            byFile: this.byFile,
            envWrites: this.envWrites,
            bodies: this.bodies,
            usesThis: this.usesThis,
            cyclic: this.cyclic,
        } = index);
    }

    run(): Summary {
        for (const [m, bodies] of this.bodies) for (const b of bodies) this.body(m, b);
        if (this.emit) this.emitFinal();
        // Summaries for the next pass.
        return this.summary();
    }
    /** Deferred flows, once every definition and call site of the pass is known. */
    private emitFinal() {
        this.finishExports();
        this.finishReads();
        this.finishThis();
        // B17: the elements of a generator call's iterator are the yielded values (`yield*`: the delegate's).
        for (const k of this.genCalls)
            for (const y of this.yields.get(k.f.id) ?? [])
                this.flow(y, k.site, {
                    kind: "store",
                    certainty: "possible",
                    via: "YIELD",
                    call: "exit",
                    site: k.site,
                });
        for (const x of this.sited)
            for (const ctx of this.chain(x.d, x.r)) this.flow(x.from, x.to, { ...x.p, ...ctx } as FlowProps);
    }
    private summary(): Summary {
        const vars = new Map<string, Shape>();
        const foreign = new Map<string, Shape>();
        for (const m of this.modules)
            for (const v of m.variables) {
                if (!v.captured) continue;
                const ds = [...(this.allDefs.get(v.id)?.values() ?? [])].filter((d) => d.value);
                const out = ds.filter((d) => d.body !== v.body);
                if (out.length)
                    foreign.set(
                        v.id,
                        mergeShapes(
                            out.map((d) => d.shape),
                            false
                        )
                    );
                const keep = CONST_LIKE.has(v.kind) && !v.mutated && !this.escaping.has(v.id) && ds.length === 1;
                vars.set(
                    v.id,
                    mergeShapes(
                        ds.map((d) => d.shape),
                        keep
                    )
                );
            }
        const rets = new Map([...this.rets].map(([k, ss]) => [k, mergeShapes(ss, false)]));
        const exports = new Map<string, Shape>();
        for (const m of this.modules) for (const e of m.exports.values()) exports.set(e.id, this.exportShape(e));
        return { vars, params: this.params, rets, exports, foreign, escaped: this.escaping };
    }

    commit() {
        for (const n of this.nodes.values()) if (!this.g.nodes.has(n.id)) this.g.addNode(n);
        for (const e of this.edges.values())
            this.g.addEdge(e.rel, e.from, e.to, { key: e.key, idx: e.idx, props: e.props });
    }

    limit(m: JsModule, message: string) {
        if (this.limited.has(m.file + message)) return;
        this.limited.add(m.file + message);
        const id = nodeId("Diagnostic", LANGUAGE, m.file, "analysis", message);
        this.node({
            id,
            layer: "diagnostic",
            language: LANGUAGE,
            type: "Diagnostic",
            file: m.file,
            loc: locOf(this.g, m.root.id),
            name: "JS_ANALYSIS_LIMIT",
            value: message,
            props: { severity: "info" },
        });
        this.edge("CONTAINS", m.fileId, id);
    }

    /** A located analysis limit: the analysis of `ast` was cut short (what was done instead is in the message). */
    private limitAt(m: JsModule, ast: JsNode, message: string) {
        const id = nodeId("Diagnostic", LANGUAGE, m.file, "analysis", ast.id);
        this.node({
            id,
            layer: "diagnostic",
            language: LANGUAGE,
            type: "Diagnostic",
            file: m.file,
            loc: locOf(this.g, ast.id),
            name: "JS_ANALYSIS_LIMIT",
            value: message,
            props: { severity: "warning" },
        });
        this.edge("CONTAINS", m.fileId, id);
    }

    // ---- emission ----
    private node(n: NodeInit) {
        if (this.emit && !this.nodes.has(n.id) && !this.g.nodes.has(n.id)) this.nodes.set(n.id, n);
        return n.id;
    }
    private edge(
        rel: Rel,
        from: string,
        to: string,
        o: { key?: string; idx?: number; props?: Record<string, unknown> } = {}
    ) {
        if (!this.emit) return;
        const k = `${rel}\0${from}\0${to}\0${o.key}\0${o.idx}\0${JSON.stringify(o.props)}`;
        if (!this.edges.has(k)) this.edges.set(k, { rel, from, to, ...o });
    }
    private flow(from: string, to: string, p: FlowProps) {
        if (from === to || !this.emit) return;
        const { kind, via, certainty, ...rest } = p;
        for (const [k, v] of Object.entries(rest)) if (v === undefined) delete rest[k];
        const k = `FLOWS_TO\0${from}\0${to}\0${JSON.stringify({ kind, via, ...rest })}`;
        const had = this.edges.get(k);
        if (had) {
            if (certainty) had.props!.certainty = certainty; // a later iteration can only weaken it
            return;
        }
        this.edges.set(k, {
            rel: "FLOWS_TO",
            from,
            to,
            props: { kind, certainty: certainty ?? "definite", via, ...rest },
        });
    }
    private sem(
        type: string,
        ast: JsNode,
        qual: string,
        props: Record<string, unknown> = {},
        name?: string | null,
        layer: "semantic" | "reference" = "semantic"
    ) {
        const id = nodeId(type, LANGUAGE, ast.id, qual);
        if (!this.emit || this.nodes.has(id) || this.g.nodes.has(id)) return id;
        const a = this.g.node(ast.id);
        this.node({
            id,
            layer,
            language: LANGUAGE,
            type,
            file: a.file,
            loc: locOf(this.g, ast.id) as Loc,
            name,
            props,
        });
        this.edge("DERIVED_FROM", id, ast.id);
        return id;
    }
    private external(of: "module" | "global" | "method" | "wrapper", name: string, member: string) {
        const id = nodeId("ExternalReference", LANGUAGE, of, name, member);
        return this.node({
            id,
            layer: "reference",
            language: LANGUAGE,
            type: "ExternalReference",
            file: null,
            name: member ? `${name}.${member}` : name,
            props:
                of === "module"
                    ? { of, specifier: name, member: member || undefined }
                    : { of, name, member: member || undefined },
        });
    }

    // ---- definitions and deferred flows ----
    private gen(v: Variable, d: Def, s: St, c: Ctx, kill = true) {
        let all = this.allDefs.get(v.id);
        if (!all) this.allDefs.set(v.id, (all = new Map()));
        all.set(`${d.id}\0${d.kind}`, d);
        if (v.body !== c.body) return;
        for (const t of c.tries) {
            const a = t.defs.get(v.id);
            if (a) a.push(d);
            else t.defs.set(v.id, [d]);
        }
        const old = kill ? [] : (s.defs(v.id) ?? []);
        s.set(
            v.id,
            [...old.filter((x) => x.id !== d.id || x.kind !== d.kind), d],
            v.captured && (v.mutated || this.prev.escaped.has(v.id)) ? undefined : d.shape.fields
        );
    }
    private defer(
        to: string,
        c: Ctx,
        items: Item[],
        o: { v?: Variable; captured?: boolean; possible?: boolean; via: string }
    ) {
        if (!this.emit) return; // only finishReads uses them
        const k = `${to}\0${o.via}`;
        let e = this.reads.get(k);
        if (!e)
            this.reads.set(
                k,
                (e = {
                    to,
                    body: c.body,
                    items: new Map(),
                    v: o.v ?? null,
                    captured: !!o.captured,
                    possible: !!o.possible,
                })
            );
        for (const it of items) e.items.set(`${it.id}\0${it.kind}\0${it.via}`, it);
    }
    private static item(d: Def, via: string, kind: FlowKind = d.kind): Item {
        return { id: d.id, kind, via, certainty: d.certainty, body: d.body, value: d.value };
    }
    /** Definition flows into their reads, with the invocation sites between the definition's body and the read's. A
     * variable read in another body than its own (a closure, a module variable read in a function) is shared by them:
     * every definition flows into the Variable node (`call: exit` out of the functions between the definition and the
     * variable's body) and the Variable into each such read (`call: enter` into the functions down to the read). The
     * hub keeps the call strings consistent (a value stored by one function is read by a sibling function: B1) with
     * definitions + reads edges instead of definitions x reads. */
    private finishReads() {
        const hubs = new Set<Variable>();
        for (const e of this.reads.values()) {
            let items = [...e.items.values()];
            let sure: boolean;
            const v = e.v;
            if (v && e.captured) {
                const ds = [...(this.allDefs.get(v.id)?.values() ?? [])].filter((d) => d.value);
                if (!ds.length) continue;
                hubs.add(v);
                // A function's variable exists once per invocation, and a closure may run in another invocation than
                // the one that defined it (a returned closure, I1): definite only for a module / static-block variable.
                sure = ds.length === 1 && CONST_LIKE.has(v.kind) && !e.possible && !this.fns.has(v.body.id);
                for (const ctx of this.chain(v.body, e.body))
                    this.flow(v.id, e.to, {
                        kind: "value",
                        certainty: sure ? undefined : "possible",
                        via: "REACHES",
                        hub: v.body.parent ? undefined : true,
                        ...ctx,
                    });
                continue;
            }
            if (v) {
                const foreign = [...(this.allDefs.get(v.id)?.values() ?? [])].filter((d) => d.body !== v.body);
                const many = foreign.filter((d) => d.value).length > FOREIGN_DIRECT;
                if (many) {
                    // Many functions assign it: through the Variable (all its definitions, possible), so N writers
                    // and M reads give N + M edges. shortcut: killed own definitions then reach too (possible).
                    hubs.add(v);
                    this.flow(v.id, e.to, {
                        kind: "value",
                        certainty: "possible",
                        via: "REACHES",
                        hub: v.body.parent ? undefined : true,
                    });
                }
                items = [...items, ...(many ? [] : foreign).map((d) => Pass.item(d, "REACHES", "value"))];
                sure = !foreign.length && items.length === 1 && items[0].value && !items[0].certainty && !e.possible;
            } else sure = items.filter((i) => i.value).length === 1 && !e.possible;
            for (const it of items) {
                if (!it.value) continue;
                const certainty = sure && !it.certainty ? undefined : "possible";
                for (const ctx of this.chain(it.body, e.body))
                    this.flow(it.id, e.to, { kind: it.kind, certainty, via: it.via, ...ctx });
            }
        }
        for (const v of hubs)
            for (const d of this.allDefs.get(v.id)!.values())
                if (d.value)
                    for (const ctx of this.chain(d.body, v.body))
                        this.flow(d.id, v.id, {
                            kind: "value",
                            certainty: d.certainty,
                            via: "REACHES",
                            // A module variable exists once per process: at it, the JavaScript calls on the path no
                            // longer matter (src/flow.ts drops their frames: B1 through intermediate calls).
                            hub: v.body.parent ? undefined : true,
                            ...ctx,
                        });
    }
    /** Invocation edges between the body a definition was made in and the body reading it: entering the functions
     * from `d` down to `r` (`call: enter`), or leaving them from `d` up to `r` (`call: exit`), one alternative per
     * combination of their call sites. Unsited when the bodies are not nested or a function has no known call. */
    private chain(d: JsNode | undefined, r: JsNode): Record<string, unknown>[] {
        if (!d || d === r) return [{}];
        const up = (from: JsNode, to: JsNode) => {
            const path: JsNode[] = [];
            for (let b: JsNode | null = from; b && b !== to; b = this.parentBody.get(b.id) ?? null) path.push(b);
            return this.parentBody.has(from.id) && path.length && this.ancestor(to, from) ? path : null;
        };
        let call: "enter" | "exit";
        let path = up(r, d);
        if (path) call = "enter";
        else if ((path = up(d, r))) call = "exit";
        else return [{}];
        path.reverse(); // outermost first
        let combos: string[][] = [[]];
        for (const b of path) {
            const fn = this.fnOf(b);
            const ss = fn ? [...(this.sites.get(fn.id) ?? [])] : [];
            // One level: an edge per call site (linear). Several: the combinations, up to SITE_LIMIT.
            if (!ss.length || (path.length > 1 && combos.length * ss.length > SITE_LIMIT)) return [{}];
            combos = combos.flatMap((cs) => ss.map((s) => [...cs, s]));
        }
        return combos.map((cs) => ({ call, site: cs.at(-1), ...(cs.length > 1 ? { sites: cs } : {}) }));
    }
    private site(f: Fn, site: string) {
        const ss = this.sites.get(f.id);
        if (ss) ss.add(site);
        else this.sites.set(f.id, new Set([site]));
    }
    private ancestor(a: JsNode, b: JsNode) {
        for (let x: JsNode | null = b; x; x = this.parentBody.get(x.id) ?? null) if (x === a) return true;
        return false;
    }
    private fnOf(b: JsNode): Fn | null {
        return this.fns.get(b.id) ?? null;
    }

    // ---- modules ----
    private lookup(m: JsModule, name: string, seen = new Set<JsModule>()): Export | null {
        const e = m.exports.get(name);
        if (e) return e;
        if (name === "default" || seen.has(m)) return null;
        seen.add(m);
        for (const s of m.stars)
            if (s.module) {
                const x = this.lookup(s.module, name, seen);
                if (x) return x;
            }
        return null;
    }
    private exportNames(m: JsModule, seen = new Set<JsModule>()): Map<string, Export> {
        const out = new Map<string, Export>();
        if (seen.has(m)) return out;
        seen.add(m);
        for (const s of m.stars)
            if (s.module) for (const [k, e] of this.exportNames(s.module, seen)) if (k !== "default") out.set(k, e);
        for (const [k, e] of m.exports) if (k !== "*") out.set(k, e);
        return out;
    }
    /** The value a module namespace gives (`import * as`, `require`, `import()`): a CommonJS module's module.exports,
     * an ES module's exports as fields (each stored into the namespace). */
    private namespace(m: JsModule, to: string, certainty?: "possible"): Shape {
        const star = m.exports.get("*");
        if (star) {
            this.flow(star.id, to, { kind: "value", certainty, via: "IMPORT" });
            return this.prev.exports.get(star.id) ?? {};
        }
        const fields: Fields = new Map();
        for (const [k, e] of this.exportNames(m)) {
            this.flow(e.id, to, { kind: "store", certainty, via: "IMPORT" });
            fields.set(k, [{ id: e.id, kind: "value", value: true, shape: this.prev.exports.get(e.id) ?? {} }]);
        }
        return { fields };
    }
    /** `weak`: the import may not give the module's final exports (a require cycle, B19; an eval-shadowed require, I5):
     * its flows are possible and its fields not known. */
    /** A computed specifier of require / import() selects the module loaded (its UnresolvedReference). */
    private specifier(site: ImportSite | undefined, value: string | undefined) {
        if (site && site.specifier === null && value)
            this.flow(value, site.target, { kind: "selector", via: "ARGUMENT", channel: "specifier" });
    }
    private importValue(site: ImportSite, name: string, to: string, weak = false): Shape {
        if (weak) return noFields(this.importValue1(site, name, to, "possible"));
        return this.importValue1(site, name, to);
    }
    private importValue1(site: ImportSite, name: string, to: string, certainty?: "possible"): Shape {
        if (site.external !== null) {
            const whole = name === "*" || name === "default";
            this.flow(site.target, to, { kind: whole ? "value" : "member", certainty, via: "IMPORT" });
            return { ext: { base: "module", name: site.external, path: whole ? [] : [name] } };
        }
        if (!site.module) {
            this.flow(site.target, to, { kind: "value", certainty, via: "IMPORT" });
            return {};
        }
        if (name === "*") return this.namespace(site.module, to, certainty);
        const e = this.lookup(site.module, name);
        if (e) {
            this.flow(e.id, to, { kind: "value", certainty, via: "IMPORT" });
            return this.prev.exports.get(e.id) ?? {};
        }
        const star = site.module.exports.get("*"); // a CommonJS module imported by name: module.exports (Node's interop)
        if (star) {
            this.flow(star.id, to, { kind: name === "default" ? "value" : "member", certainty, via: "IMPORT" });
            return name === "default" ? (this.prev.exports.get(star.id) ?? {}) : {};
        }
        return {};
    }
    private finishExports() {
        for (const m of this.modules)
            for (const e of m.exports.values()) {
                for (const v of e.locals) {
                    const ds = [...(this.allDefs.get(v.id)?.values() ?? [])];
                    const sure = ds.length === 1 && ds[0].value;
                    for (const d of ds)
                        if (d.value)
                            this.flow(d.id, e.id, {
                                kind: d.kind === "store" ? "store" : "value",
                                certainty: sure ? undefined : "possible",
                                via: "EXPORT",
                            });
                }
                if (e.from?.site) {
                    const t = e.from.site;
                    if (e.from.name === "*" && t.module) {
                        for (const x of this.exportNames(t.module).values())
                            this.flow(x.id, e.id, { kind: "store", via: "IMPORT" });
                    } else this.importValue(t, e.from.name, e.id);
                }
                if (e.named) this.flow(e.id, m.exports.get("*")!.id, { kind: "store", via: "EXPORT" });
            }
    }
    private exportShape(e: Export): Shape {
        const parts: Shape[] = [];
        let top = true;
        for (const v of e.locals)
            for (const d of this.allDefs.get(v.id)?.values() ?? []) {
                if (!d.value) continue;
                parts.push(d.shape);
                if (d.body !== e.module.root) top = false;
            }
        for (const x of this.exportVals.get(e.id) ?? []) {
            parts.push(x.shape);
            if (!x.top) top = false;
        }
        if (e.from?.site?.module) {
            const t = e.from.name === "*" ? null : this.lookup(e.from.site.module, e.from.name);
            if (t) parts.push(this.prev.exports.get(t.id) ?? {});
        }
        const s = mergeShapes(parts, top);
        if (e.name === "*") {
            // module.exports' properties: its named exports (exports.x, module.exports = {x}) and a value's fields.
            const fields: Fields = new Map(s.fields ?? []);
            for (const x of e.module.exports.values())
                if (x !== e)
                    fields.set(x.name, [
                        { id: x.id, kind: "value", value: true, shape: this.prev.exports.get(x.id) ?? {} },
                    ]);
            return { ...s, fields };
        }
        return s;
    }
    /** `weak`: a CommonJS export write that may not reach importers (semantics' cjsWeak, B4). */
    private exportValue(e: Export, val: Val, c: Ctx, weak = false) {
        this.flow(val.id, e.id, {
            kind: "value",
            certainty: weak || e.values.length > 1 ? "possible" : undefined,
            via: "EXPORT",
        });
        let a = this.exportVals.get(e.id);
        if (!a) this.exportVals.set(e.id, (a = []));
        a.push({ shape: val.shape, top: c.body === c.m.root });
    }

    // ---- bodies ----
    private body(m: JsModule, b: JsNode) {
        try {
            this.body1(m, b);
        } catch (e) {
            // A last resort: nothing in the input may crash the repository build (statement nesting, unforeseen shapes).
            if (!(e instanceof RangeError)) throw e;
            this.depth = 0;
            this.limitAt(
                m,
                b,
                "nesting deeper than the analyser's stack: the rest of this body is not analysed (its flows are missing)"
            );
        }
    }
    private body1(m: JsModule, b: JsNode) {
        const fn = m.functions.get(b.id) ?? null;
        const c: Ctx = { m, body: b, fn, targets: [], tries: [], labels: [] };
        const s = new St();
        if (!b.parent) {
            for (const n of m.kids(b, "body")) if (n?.type === "ImportDeclaration") this.imports(n, s, c);
            const e = m.result.embedded;
            // Embedded code: each wrapper parameter the script uses holds its API (GS2), from the call that runs it.
            const used = e ? new Set([...m.refs.values()].map((r) => r.v?.id)) : null;
            for (const v of m.variables)
                if (e && m.wrappers.has(v.id) && used!.has(v.id)) {
                    const { api, rule } = WRAPPER_APIS[v.name] ?? { api: { base: "wrapper", name: v.name, path: [] } };
                    const from = this.external(api.base, api.name, api.path.join("."));
                    this.flow(from, v.id, { kind: "value", via: "WRAPPER", ...summaryOf(e, rule ?? ["GS2"]) });
                    this.gen(v, { id: v.id, kind: "value", value: true, body: b, shape: { ext: api } }, s, c);
                }
            this.hoist(m.kids(b, "body"), s, c);
            this.stmts(m.kids(b, "body"), s, c);
            // GS5: the result is undefined when the body completes without a return.
            if (e && this.emit) e.completes = !s.dead;
        } else if (fn) {
            if (fn.args) this.gen(fn.args, { id: fn.args.id, kind: "value", value: true, body: b, shape: {} }, s, c);
            for (const p of fn.params) this.param(fn, p, s, c);
            const body = m.kid(b, "body")!;
            if (body.type === "BlockStatement") {
                this.hoist(m.kids(body, "body"), s, c);
                this.stmts(m.kids(body, "body"), s, c);
            } else this.returned(this.expr(body, s, c), c);
        } else if (b.type === "StaticBlock") {
            this.hoist(m.kids(b, "body"), s, c);
            this.stmts(m.kids(b, "body"), s, c);
        } else this.expr(b, s, c); // a class field initializer
    }
    private param(fn: Fn, p: Fn["params"][number], s: St, c: Ctx) {
        if (p.dflt) {
            const d = this.expr(p.dflt, s, c);
            this.flow(d.id, p.id, { kind: "select", certainty: "possible", via: "DEFAULT" });
        }
        const fns = this.prev.params.get(p.id);
        const shape: Shape = fns ? { fns } : {};
        if (p.target.type === "Identifier") {
            const ref = c.m.bindings.get(p.target.id);
            if (!ref) return;
            this.edge("WRITES", fn.ast.id, ref.id, { props: { access: p.target.id } });
            this.gen(ref, { id: p.id, kind: "value", value: true, body: c.body, shape }, s, c);
        } else
            this.destructure(
                p.target,
                [{ id: p.id, kind: "value", via: "PARAMETER", value: true, body: c.body }],
                {},
                fn.ast,
                s,
                c
            );
    }
    private hoist(list: (JsNode | null)[], s: St, c: Ctx) {
        for (let n of list) {
            if (n && (n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration"))
                n = c.m.kid(n, "declaration");
            if (n?.type !== "FunctionDeclaration") continue;
            const id = c.m.kid(n, "id");
            const v = id && c.m.bindings.get(id.id);
            if (!v) continue;
            this.edge("WRITES", n.id, v.id, { props: { access: id.id } });
            this.gen(
                v,
                { id: n.id, kind: "value", value: true, body: c.body, shape: { fns: [c.m.functions.get(n.id)!] } },
                s,
                c
            );
        }
    }
    private imports(n: JsNode, s: St, c: Ctx) {
        const site = c.m.imports.get(n.id);
        for (const sp of c.m.kids(n, "specifiers")) {
            const local = sp && c.m.kid(sp, "local");
            const v = local && c.m.bindings.get(local.id);
            if (!sp || !v || !site) continue;
            const imported = c.m.kid(sp, "imported");
            const name =
                sp.type === "ImportDefaultSpecifier"
                    ? "default"
                    : sp.type === "ImportNamespaceSpecifier"
                      ? "*"
                      : String(imported?.native.name ?? imported?.native.value);
            const shape = this.importValue(site, name, sp.id);
            this.edge("WRITES", n.id, v.id, { props: { access: local.id } });
            this.gen(v, { id: sp.id, kind: "value", value: true, body: c.body, shape }, s, c);
        }
    }
    private returned(val: Val, c: Ctx) {
        // Embedded code: a return of the top-level body is the script's result (GS1, GS5).
        if (!c.fn && c.body === c.m.root && this.emit) c.m.result.embedded?.returns.add(val.id);
        if (!c.fn) return;
        let a = this.rets.get(c.fn.id);
        if (!a) this.rets.set(c.fn.id, (a = []));
        a.push(noFields(val.shape));
    }

    // ---- statements ----
    private stmts(list: (JsNode | null)[], s: St, c: Ctx) {
        for (const n of list) if (n) this.stmt(n, s, c);
    }
    private stmt(n: JsNode, s: St, c: Ctx) {
        const m = c.m;
        const labels = c.labels;
        c.labels = [];
        switch (n.type) {
            case "ExpressionStatement":
                this.expr(m.kid(n, "expression"), s, c);
                return;
            case "VariableDeclaration":
                for (const d of m.kids(n, "declarations")) if (d) this.declarator(d, s, c);
                return;
            case "FunctionDeclaration": {
                // Annex B.3.3: evaluating a sloppy block function declaration also sets the function-scope `var`.
                const outer = m.annexB.get(n.id);
                const id = m.kid(n, "id");
                if (!outer || !id) return;
                this.edge("WRITES", n.id, outer.id, { props: { access: id.id } });
                const shape = { fns: [m.functions.get(n.id)!] };
                this.gen(outer, { id: n.id, kind: "value", value: true, body: c.body, shape }, s, c);
                return;
            }
            case "EmptyStatement":
            case "DebuggerStatement":
            case "ImportDeclaration":
            case "ExportAllDeclaration":
                return;
            case "ClassDeclaration": {
                const val = this.classValue(n, s, c);
                const id = m.kid(n, "id");
                const v = id && m.bindings.get(id.id);
                if (v) {
                    this.edge("WRITES", n.id, v.id, { props: { access: id.id } });
                    this.gen(v, { id: n.id, kind: "value", value: true, body: c.body, shape: val.shape }, s, c);
                }
                return;
            }
            case "ExportNamedDeclaration": {
                const d = m.kid(n, "declaration");
                if (d) this.stmt(d, s, c);
                if (!m.kid(n, "source"))
                    for (const sp of m.kids(n, "specifiers")) {
                        const l = sp && m.kid(sp, "local");
                        const ref = l && m.refs.get(l.id);
                        if (ref) this.edge("READS", sp!.id, ref.target, { props: { access: l!.id } });
                    }
                return;
            }
            case "ExportDefaultDeclaration": {
                const d = m.kid(n, "declaration")!;
                const e = m.exports.get("default")!;
                if (d.type === "FunctionDeclaration")
                    this.exportValue(e, { id: d.id, shape: { fns: [m.functions.get(d.id)!] } }, c);
                else if (d.type === "ClassDeclaration") {
                    this.stmt(d, s, c);
                    this.exportValue(e, { id: d.id, shape: { cls: { ast: d, module: m } } }, c);
                } else this.exportValue(e, this.expr(d, s, c), c);
                return;
            }
            case "BlockStatement":
            case "StaticBlock":
                this.labelled(labels, s, c, () => {
                    this.hoist(m.kids(n, "body"), s, c);
                    this.stmts(m.kids(n, "body"), s, c);
                });
                return;
            case "IfStatement": {
                this.expr(m.kid(n, "test"), s, c);
                const a = s.copy();
                const b = s.copy();
                this.labelled(labels, a, c, () => this.stmt(m.kid(n, "consequent")!, a, c));
                const alt = m.kid(n, "alternate");
                if (alt) this.stmt(alt, b, c);
                s.replace(St.merge(a, b));
                return;
            }
            case "LabeledStatement":
                c.labels = [...labels, String(m.kid(n, "label")?.native.name)];
                this.stmt(m.kid(n, "body")!, s, c);
                c.labels = [];
                return;
            case "BreakStatement":
            case "ContinueStatement": {
                const label = m.kid(n, "label")?.native.name as string | undefined;
                const t = [...c.targets]
                    .reverse()
                    .find((x) =>
                        label
                            ? x.labels.includes(label)
                            : x.kind !== "label" && (n.type === "BreakStatement" || x.kind === "loop")
                    );
                if (t) (n.type === "BreakStatement" ? t.breaks : t.continues).push(s.copy());
                s.dead = true;
                return;
            }
            case "ReturnStatement": {
                const arg = m.kid(n, "argument");
                if (arg) this.returned(this.expr(arg, s, c), c);
                s.dead = true;
                return;
            }
            case "ThrowStatement": {
                const val = this.expr(m.kid(n, "argument"), s, c);
                c.tries.at(-1)?.throws.push(val);
                s.dead = true;
                return;
            }
            case "TryStatement":
                return this.tryStmt(n, s, c);
            case "SwitchStatement":
                return this.switchStmt(n, s, c, labels);
            case "WhileStatement":
            case "DoWhileStatement":
            case "ForStatement":
            case "ForInStatement":
            case "ForOfStatement":
                return this.loop(n, s, c, labels);
            case "WithStatement":
                this.expr(m.kid(n, "object"), s, c);
                this.stmt(m.kid(n, "body")!, s, c);
                return;
        }
        this.generic(n, s, c);
    }
    /** A labelled non-loop statement: `break label` inside it continues after it. */
    private labelled(labels: string[], s: St, c: Ctx, f: () => void) {
        if (!labels.length) return f();
        const t = { kind: "label" as const, labels, breaks: [] as St[], continues: [] as St[] };
        c.targets.push(t);
        f();
        c.targets.pop();
        s.replace(St.merge(s, ...t.breaks));
    }
    private declarator(d: JsNode, s: St, c: Ctx) {
        const m = c.m;
        const id = m.kid(d, "id")!;
        const init = m.kid(d, "init");
        const kind = d.parent?.native.kind;
        if (!init) {
            // `var x;` redeclares (no new value); `let x;` is undefined.
            if (kind !== "var" && id.type === "Identifier") {
                const v = m.bindings.get(id.id);
                if (v) {
                    this.edge("WRITES", d.id, v.id, { props: { access: id.id } });
                    this.gen(v, { id: d.id, kind: "value", value: false, body: c.body, shape: {} }, s, c);
                }
            }
            return;
        }
        const val = this.expr(init, s, c);
        this.flow(val.id, d.id, { kind: "value", via: "DECLARE" });
        if (id.type === "Identifier") {
            const v = m.bindings.get(id.id);
            if (!v) return;
            this.edge("WRITES", d.id, v.id, { props: { access: id.id } });
            this.gen(v, { id: d.id, kind: "value", value: true, body: c.body, shape: val.shape }, s, c);
        } else
            this.destructure(
                id,
                [{ id: d.id, kind: "value", via: "DECLARE", value: true, body: c.body }],
                val.shape,
                d,
                s,
                c
            );
    }
    private tryStmt(n: JsNode, s: St, c: Ctx) {
        const m = c.m;
        const pre = s.copy();
        const t = { throws: [] as Val[], defs: new Map<string, Def[]>() };
        c.tries.push(t);
        this.stmt(m.kid(n, "block")!, s, c);
        c.tries.pop();
        const throws = t.throws;
        // An exception may come from anywhere in the block (B14): the state before it, at its end, and every definition
        // made in it (also one a later statement of the block replaces) may reach the handler and the finalizer.
        const live = s.copy();
        live.dead = false;
        const thrown = St.merge(pre, live);
        for (const [v, ds] of t.defs) {
            const all = new Map((thrown.defs(v) ?? [UNDEF]).map((d) => [`${d.id}\0${d.kind}`, d]));
            for (const d of ds) all.set(`${d.id}\0${d.kind}`, d);
            thrown.set(v, [...all.values()], undefined);
        }
        const handler = m.kid(n, "handler");
        let after = s;
        if (handler) {
            const cs = thrown.copy();
            const param = m.kid(handler, "param");
            if (param)
                this.destructure(
                    param,
                    throws.map((t) => ({
                        id: t.id,
                        kind: "value" as const,
                        via: "THROW",
                        certainty: "possible" as const,
                        value: true,
                        body: c.body,
                    })),
                    {},
                    handler,
                    cs,
                    c
                );
            this.stmt(m.kid(handler, "body")!, cs, c);
            after = St.merge(s, cs);
        }
        const fin = m.kid(n, "finalizer");
        if (fin) {
            const dead = after.dead;
            const fs = St.merge(after, thrown); // also run when the block (or the handler) throws
            fs.dead = false;
            this.stmt(fin, fs, c);
            if (dead) fs.dead = true;
            after = fs;
        }
        s.replace(after);
    }
    private switchStmt(n: JsNode, s: St, c: Ctx, labels: string[]) {
        const m = c.m;
        this.expr(m.kid(n, "discriminant"), s, c);
        const t = { kind: "switch" as const, labels, breaks: [] as St[], continues: [] as St[] };
        c.targets.push(t);
        let fall: St | null = null;
        let dflt = false;
        for (const k of m.kids(n, "cases")) {
            if (!k) continue;
            const test = m.kid(k, "test");
            if (test) this.expr(test, s, c);
            else dflt = true;
            const entry: St = fall ? St.merge(s, fall) : s.copy();
            this.stmts(m.kids(k, "consequent"), entry, c);
            fall = entry;
        }
        c.targets.pop();
        const ends = [...t.breaks, ...(fall ? [fall] : []), ...(dflt ? [] : [s])];
        s.replace(ends.length ? St.merge(...ends) : s);
        // Continues inside a switch belong to the enclosing loop.
        const outer = [...c.targets].reverse().find((x) => x.kind === "loop");
        if (outer) outer.continues.push(...t.continues);
    }
    private loop(n: JsNode, s: St, c: Ctx, labels: string[]) {
        const m = c.m;
        const k = (key: string) => m.kid(n, key);
        if (n.type === "ForStatement") {
            const init = k("init");
            if (init?.type === "VariableDeclaration") this.stmt(init, s, c);
            else if (init) this.expr(init, s, c);
        }
        const iterable =
            n.type === "ForInStatement" || n.type === "ForOfStatement" ? this.expr(k("right"), s, c) : null;
        const head = this.heads.get(n.id);
        let entry = head && !s.dead ? St.merge(s, head) : s.copy();
        let exit = s.copy();
        let breaks: St[] = [];
        let stable = false;
        for (let i = 0; i < LOOP_LIMIT && !stable; i++) {
            const st = entry.copy();
            const t = { kind: "loop" as const, labels, breaks: [] as St[], continues: [] as St[] };
            if (n.type !== "DoWhileStatement" && k("test")) this.expr(k("test"), st, c);
            if (n.type !== "DoWhileStatement") exit = st.copy();
            if (iterable) this.forHead(n, iterable, st, c);
            c.targets.push(t);
            this.stmt(k("body")!, st, c);
            c.targets.pop();
            const back = St.merge(st, ...t.continues);
            if (n.type === "DoWhileStatement") {
                if (k("test")) this.expr(k("test"), back, c);
                exit = back.copy();
            }
            if (n.type === "ForStatement" && k("update")) this.expr(k("update"), back, c);
            breaks = t.breaks;
            const next = St.merge(entry, back);
            stable = St.same(next, entry);
            entry = next;
        }
        if (!stable)
            this.limit(m, `loop fixed point not reached in ${LOOP_LIMIT} iterations (line ${this.g.node(n.id).line})`);
        this.heads.set(n.id, entry);
        // for-in/of may run zero times: the entry state (with every iteration's definitions) leaves too.
        s.replace(St.merge(iterable ? entry : exit, ...breaks));
    }
    private forHead(n: JsNode, iterable: Val, s: St, c: Ctx) {
        const left = c.m.kid(n, "left")!;
        const kind: FlowKind = n.type === "ForOfStatement" ? "member" : "transform"; // for-in: the keys
        const item: Item = { id: iterable.id, kind, via: "ELEMENT", value: true, body: c.body };
        const target = left.type === "VariableDeclaration" ? c.m.kid(c.m.kids(left, "declarations")[0]!, "id")! : left;
        // An element may be an object held by the iterable: stores through it reach the iterable's objects (B3).
        this.destructure(target, [item], { objs: iterable.shape.objs }, n, s, c);
    }

    // ---- writes ----
    /** Bind `from` (flows into the target) to a declaration / assignment pattern; `op` is the WRITES operation. */
    private destructure(t: JsNode | null, from: Item[], shape: Shape, op: JsNode, s: St, c: Ctx) {
        if (!t) return; // a part the parser left out when it recovered from a syntax error
        const m = c.m;
        switch (t.type) {
            case "Identifier": {
                const v = m.bindings.get(t.id);
                const ref: Ref | undefined = v
                    ? { target: v.id, resolution: "exact", v, global: null }
                    : m.refs.get(t.id);
                if (!ref || ref.resolution === "interpolation") return;
                this.edge("WRITES", op.id, ref.target, { props: { access: t.id } });
                this.defer(t.id, c, from, { via: from[0]?.via ?? "ASSIGN" });
                if (ref.v) this.gen(ref.v, { id: t.id, kind: "value", value: true, body: c.body, shape }, s, c);
                return;
            }
            case "MemberExpression":
            case "OptionalMemberExpression":
                const obj = this.target(t, s, c);
                for (const f of from) this.storeInto(t, { id: f.id, shape: {} }, s, c, f, obj);
                return;
            case "ObjectPattern":
                for (const p of m.kids(t, "properties")) {
                    if (!p) continue;
                    if (p.type === "RestElement") {
                        this.destructure(
                            m.kid(p, "argument")!,
                            this.sub(from, shape, null, "PROPERTY", p, s, c).from,
                            {},
                            op,
                            s,
                            c
                        );
                        continue;
                    }
                    if (p.native.computed) this.expr(m.kid(p, "key"), s, c);
                    const sub = this.sub(from, shape, propertyKey(m, p), "PROPERTY", m.kid(p, "value")!, s, c);
                    this.destructure(m.kid(p, "value")!, sub.from, sub.shape, op, s, c);
                }
                return;
            case "ArrayPattern":
                m.kids(t, "elements").forEach((e, i) => {
                    if (!e) return;
                    const rest = e.type === "RestElement";
                    const sub = this.sub(from, shape, rest ? null : String(i), "ELEMENT", e, s, c);
                    this.destructure(rest ? m.kid(e, "argument")! : e, sub.from, sub.shape, op, s, c);
                });
                return;
            case "AssignmentPattern": {
                const d = this.expr(m.kid(t, "right"), s, c);
                const alts: Item[] = [
                    ...from.map((f) => ({ ...f, certainty: "possible" as const })),
                    { id: d.id, kind: "select", via: "DEFAULT", certainty: "possible", value: true, body: c.body },
                ];
                this.destructure(m.kid(t, "left")!, alts, mergeShapes([shape, d.shape]), op, s, c);
                return;
            }
            case "RestElement":
                this.destructure(m.kid(t, "argument")!, from, shape, op, s, c);
                return;
        }
        this.expr(t, s, c);
    }
    /** The part `key` of a destructured value: the known field's definitions, else what a member model gives for the
     * API part (`const [, , a] = process.argv`; `el`: the pattern element), else a member of every source. */
    private sub(
        from: Item[],
        shape: Shape,
        key: string | null,
        via: string,
        el: JsNode,
        s: St,
        c: Ctx
    ): { from: Item[]; shape: Shape } {
        const f = key === null ? undefined : shape.fields?.get(key);
        if (f)
            return {
                from: f.map((d) => ({
                    ...Pass.item(d, via, "value"),
                    certainty: f.length > 1 ? "possible" : d.certainty,
                })),
                shape: mergeShapes(f.map((d) => d.shape)),
            };
        const ext = shape.ext && key !== null ? { ...shape.ext, path: [...shape.ext.path, key] } : undefined;
        const res = ext ? (this.model(ext)?.member?.(this.api(el, ext, [], null, s, c)) ?? null) : null;
        if (res?.value) {
            const { id, kind, via: v } = res.value;
            const body = this.declared.has(id) ? c.m.root : undefined; // a process node: entering functions is sited
            const certainty = this.envWritten(ext!) || ext!.dyn ? ("possible" as const) : undefined;
            return { from: [{ id, kind, via: v, value: true, body, certainty }], shape: res.shape ?? {} };
        }
        return { from: from.map((x) => ({ ...x, kind: part(x.kind), via })), shape: ext ? { ext } : {} };
    }
    /** Evaluate an assignment target's object (and computed key); the object Identifier is read. */
    private target(t: JsNode, s: St, c: Ctx): Val {
        const obj = c.m.kid(t, "object")!;
        const val = obj.type === "Super" ? { id: obj.id, shape: {} } : this.expr(obj, s, c);
        if (t.native.computed && memberKey(c.m, t) === null) this.expr(c.m.kid(t, "property"), s, c);
        return val;
    }
    /** `o.k = v` (or a pattern / compound target): the value becomes a part of `o` — a store into the root
     * Identifier, which (already reached by o's old value) is o's new definition; a static key updates o's fields. */
    private storeInto(t: JsNode, val: Val, s: St, c: Ctx, item?: Item, obj?: Val) {
        const m = c.m;
        let root = m.kid(t, "object")!;
        let depth = 1;
        while (isMember(root)) {
            root = m.kid(root, "object")!;
            depth++;
        }
        // The object may also be reached through aliases: the value is stored into the objects it may be (B3).
        this.storeObjs(val.id, obj?.shape.objs);
        if (root.type === "ThisExpression" && depth === 1) return this.storeThis(val.id, c);
        const ref = root.type === "Identifier" ? m.refs.get(root.id) : undefined;
        const v = ref?.v;
        const env = envWrite(m, t);
        if (env !== null) {
            // `process.env.X = v` sets the process's environment (B15): later reads of X in this module may see v
            // (the inherited X is then possible: see member()); a computed name writes the environment `@`.
            const e = this.declare(m, "EnvironmentEntry", env, {}, env);
            this.modelFlow(val.id, e, { kind: "value", certainty: "possible", via: "ENV" }, c);
        }
        if (!v) return;
        this.flow(val.id, root.id, { kind: "store", certainty: item?.certainty, via: "PROPERTY" });
        const key = depth === 1 ? memberKey(m, t) : null;
        const old = v.body === c.body ? s.fields(v.id) : undefined;
        let fields: Fields | undefined;
        if (old && key !== null) {
            fields = new Map(old);
            fields.set(key, [
                { id: val.id, kind: "value", value: true, certainty: item?.certainty, body: c.body, shape: val.shape },
            ]);
        }
        const ds = v.body === c.body ? (s.defs(v.id) ?? []) : [];
        const shape = {
            ...mergeShapes(
                ds.map((d) => d.shape),
                false
            ),
            fields,
        };
        this.gen(v, { id: root.id, kind: "value", value: true, body: c.body, shape }, s, c);
    }

    /** A process.env entry the analysed code may write (anywhere, B15): its inherited value is only possible. */
    private envWritten(ext: ApiRef) {
        return (
            ext.base === "global" &&
            ext.name === "process" &&
            ext.path[0] === "env" &&
            (this.envWrites.has("@") || (ext.path.length === 2 && this.envWrites.has(ext.path[1])))
        );
    }
    private storeObjs(from: string, objs: string[] | undefined, p: Partial<FlowProps> = {}) {
        for (const o of objs ?? []) this.flow(from, o, { kind: "store", certainty: "possible", via: "PROPERTY", ...p });
    }
    /** `this.k = v`: stored into the objects the calls of the function give as `this` (finishThis). */
    private storeThis(from: string, c: Ctx) {
        for (let b: JsNode | null = c.body; b; b = this.parentBody.get(b.id) ?? null) {
            const f = this.fns.get(b.id);
            if (!f) return; // a module, static block or field initializer: `this` is not modelled
            if (f.ast.type === "ArrowFunctionExpression") continue; // an arrow function's `this` is its parent's
            let a = this.thisStores.get(f.id);
            if (!a) this.thisStores.set(f.id, (a = []));
            a.push({ id: from, body: c.body });
            return;
        }
    }
    private finishThis() {
        for (const k of this.thisCalls)
            for (const f of k.fns)
                for (const st of this.thisStores.get(f.id) ?? [])
                    for (const ctx of st.body === f.ast ? [{}] : this.chain(st.body, f.ast)) {
                        // Leave the store's body (nested arrow functions) and the function at the call.
                        // (An arrow function without known call: only the function's frame is on the call string.)
                        const inner = ctx.call === "exit" ? ((ctx.sites as string[] | undefined) ?? [ctx.site]) : [];
                        const sites = [k.site, ...(inner as string[])];
                        this.storeObjs(st.id, k.objs, {
                            call: "exit",
                            site: sites.at(-1),
                            ...(sites.length > 1 ? { sites } : {}),
                        });
                    }
    }

    // ---- expressions ----
    private depth = 0; // expression recursion depth
    private expr(n: JsNode | null, s: St, c: Ctx): Val {
        if (!n) return { id: "", shape: {} };
        if (this.depth >= EXPR_DEPTH && this.children.get(n.id)?.length) return this.cut(n, s, c);
        this.depth++;
        const v = this.expr1(n, s, c);
        this.depth--;
        return v;
    }
    /** An expression nested too deep to analyse recursively, walked iteratively and taken conservatively: every read in
     * it may reach its value (`transform`, possible) and every variable it assigns (an added definition: the expression
     * node), its calls are unresolved with this reason (their results reach the value too). Nested functions are
     * analysed as usual (they are bodies of their own). */
    private cut(n: JsNode, s: St, c: Ctx): Val {
        const m = c.m;
        const reason = `expression nested deeper than ${EXPR_DEPTH} levels, not analysed in detail`;
        this.limitAt(
            m,
            n,
            `${reason}: every value read in it may reach its result and the variables it assigns; its calls are not resolved`
        );
        const into = (from: string) =>
            this.flow(from, n.id, { kind: "transform", certainty: "possible", via: "LIMIT" });
        const stack = [n];
        while (stack.length) {
            const x = stack.pop()!;
            if (x !== n && (FUNCTION_TYPES.has(x.type) || m.bodyOf.get(x.id) === x)) continue;
            const p = x.parent;
            const written =
                x.type === "Identifier" &&
                p !== null &&
                ((p.type === "AssignmentExpression" && x.key === "left") ||
                    (p.type === "UpdateExpression" && x.key === "argument"));
            const ref = x.type === "Identifier" ? m.refs.get(x.id) : undefined;
            if (ref && written) {
                this.edge("WRITES", p.id, ref.target, { props: { access: x.id } });
                if (ref.v)
                    this.gen(ref.v, { id: n.id, kind: "value", value: true, body: c.body, shape: {} }, s, c, false);
            } else if (ref) {
                into(this.read(x, s, c).id);
                this.forget(x, s, c); // whatever the region does with it, its fields are no longer known
            }
            if (CALLS.has(x.type)) {
                const callee = m.kid(x, x.type === "TaggedTemplateExpression" ? "tag" : "callee")!;
                const u = this.sem(
                    "UnresolvedReference",
                    x,
                    "callee",
                    { kind: "callee", reason },
                    displayName(m, callee),
                    "reference"
                );
                this.edge("CALLS", x.id, u, { props: { certainty: "definite" } });
                into(x.id);
            }
            const kids = this.children.get(x.id);
            if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        }
        return { id: n.id, shape: {} };
    }
    private expr1(n: JsNode, s: St, c: Ctx): Val {
        const m = c.m;
        const k = (key: string) => m.kid(n, key);
        const op = (from: Val, kind: FlowKind, via = "OPERAND", certainty?: "possible") => {
            if (from.id) this.flow(from.id, n.id, { kind, certainty, via });
        };
        if (LITERALS.has(n.type)) return { id: n.id, shape: n.type === "StringLiteral" ? { prim: "string" } : {} };
        switch (n.type) {
            case "Identifier":
                return this.read(n, s, c);
            case "TemplateLiteral":
                for (const e of m.kids(n, "expressions")) if (e) op(this.expr(e, s, c), "interpolate", "TEMPLATE");
                return { id: n.id, shape: { prim: "string" } };
            case "BinaryExpression":
            case "LogicalExpression": {
                // A left-nested chain (`a + b + c …`: thousands of terms in generated code) is walked iteratively.
                const spine = [n];
                for (let l = k("left"); l?.type === n.type; l = m.kid(l, "left")) spine.push(l);
                const first = m.kid(spine.at(-1)!, "left");
                let prev = first && first.type !== "PrivateName" ? this.expr(first, s, c) : { id: "", shape: {} };
                for (let i = spine.length - 1; i >= 0; i--) {
                    const x = spine[i];
                    const to = (from: Val, kind: FlowKind, certainty?: "possible") => {
                        if (from.id) this.flow(from.id, x.id, { kind, certainty, via: "OPERAND" });
                    };
                    if (x.type === "LogicalExpression") {
                        to(prev, "select", "possible");
                        const b = s.copy(); // the right operand is evaluated on some paths only
                        const r = this.expr(m.kid(x, "right"), b, c);
                        to(r, "select", "possible");
                        s.replace(St.merge(s, b));
                        prev = { id: x.id, shape: mergeShapes([prev.shape, r.shape], false) };
                    } else {
                        const kind: FlowKind = COMPARISON.has(String(x.native.operator)) ? "predicate" : "transform";
                        to(prev, kind);
                        const r = this.expr(m.kid(x, "right"), s, c);
                        to(r, kind);
                        // `+` with a string operand concatenates: a string.
                        const str =
                            x.native.operator === "+" && (prev.shape.prim === "string" || r.shape.prim === "string");
                        prev = { id: x.id, shape: str ? { prim: "string" } : {} };
                    }
                }
                return prev;
            }
            case "ConditionalExpression": {
                this.expr(k("test"), s, c);
                const a = s.copy();
                const b = s.copy();
                const x = this.expr(k("consequent"), a, c);
                const y = this.expr(k("alternate"), b, c);
                op(x, "select", "OPERAND", "possible");
                op(y, "select", "OPERAND", "possible");
                s.replace(St.merge(a, b));
                return { id: n.id, shape: mergeShapes([x.shape, y.shape], false) };
            }
            case "UnaryExpression": {
                const operator = String(n.native.operator);
                const arg = k("argument");
                if (operator === "delete") {
                    if (isMember(arg)) {
                        this.target(arg!, s, c);
                        this.forget(m.kid(arg!, "object")!, s, c);
                    } else this.expr(arg, s, c);
                    return { id: n.id, shape: {} };
                }
                const a = this.expr(arg, s, c);
                if (operator !== "void") op(a, operator === "!" || operator === "typeof" ? "predicate" : "transform");
                return { id: n.id, shape: {} };
            }
            case "UpdateExpression":
                return this.update(n, s, c);
            case "AssignmentExpression":
                return this.assign(n, s, c);
            case "SequenceExpression": {
                let last: Val = { id: "", shape: {} };
                for (const e of m.kids(n, "expressions")) last = this.expr(e, s, c);
                op(last, "value");
                return { id: n.id, shape: last.shape };
            }
            case "AwaitExpression": {
                const a = this.expr(k("argument"), s, c);
                op(a, "value", "AWAIT");
                return { id: n.id, shape: a.shape };
            }
            case "YieldExpression": {
                // The yielded value is an element of the iterator the generator's call returns (finishYields); the
                // yield's own result is what the consumer passes to next(): no inflow (flow.ts: generator-input).
                const a = this.expr(k("argument"), s, c);
                if (a.id && c.fn) {
                    const ys = this.yields.get(c.fn.id);
                    if (ys) ys.push(a.id);
                    else this.yields.set(c.fn.id, [a.id]);
                }
                return { id: n.id, shape: {} };
            }
            case "ObjectExpression":
                return this.object(n, s, c);
            case "ArrayExpression":
                return this.array(n, s, c);
            case "MemberExpression":
            case "OptionalMemberExpression":
                return this.member(n, s, c).val;
            case "CallExpression":
            case "OptionalCallExpression":
            case "NewExpression":
            case "TaggedTemplateExpression":
                return this.call(n, s, c);
            case "FunctionExpression":
            case "ArrowFunctionExpression":
                return { id: n.id, shape: { fns: [m.functions.get(n.id)!] } };
            case "ClassExpression":
                return this.classValue(n, s, c);
            case "ImportExpression": {
                const src = this.expr(k("source"), s, c);
                this.expr(k("options"), s, c);
                const site = m.imports.get(n.id);
                this.specifier(site, src.id);
                return { id: n.id, shape: site ? this.importValue(site, "*", n.id) : {} };
            }
            case "ParenthesizedExpression": {
                const a = this.expr(k("expression"), s, c);
                op(a, "value");
                return { id: n.id, shape: a.shape };
            }
            case "ThisExpression":
            case "Super":
            case "MetaProperty":
            case "Import":
            case "PrivateName":
                return { id: n.id, shape: {} };
        }
        this.generic(n, s, c);
        return { id: n.id, shape: {} };
    }
    /** Any other node: its children, so every nested reference, call and function is still analysed. */
    private generic(n: JsNode, s: St, c: Ctx) {
        for (const ch of this.children.get(n.id) ?? []) {
            if (FUNCTION_TYPES.has(ch.type) || c.m.bodyOf.get(ch.id) === ch) continue;
            if (/Statement$|Declaration$/.test(ch.type)) this.stmt(ch, s, c);
            else this.expr(ch, s, c);
        }
    }
    private classValue(n: JsNode, s: St, c: Ctx): Val {
        const m = c.m;
        this.expr(m.kid(n, "superClass"), s, c);
        for (const d of m.kids(n, "decorators")) this.expr(d, s, c);
        for (const el of m.kids(m.kid(n, "body")!, "body")) {
            if (!el) continue;
            if (el.native.computed) this.expr(m.kid(el, "key"), s, c);
            for (const d of m.kids(el, "decorators")) this.expr(d, s, c);
        }
        return { id: n.id, shape: { cls: { ast: n, module: m } } };
    }

    /** A reference read: READS from its parent, definitions (or the Global / UnresolvedReference) into it. */
    private read(n: JsNode, s: St, c: Ctx): Val {
        const ref = c.m.refs.get(n.id);
        if (!ref) return { id: n.id, shape: {} }; // not a reference (cannot happen for expression positions)
        // A `${{ }}` placeholder: source text spliced in before parsing (its Interpolation flows in), not a variable.
        if (ref.resolution === "interpolation") return { id: n.id, shape: {} };
        this.edge("READS", n.parent!.id, ref.target, { props: { access: n.id } });
        const dynamic = ref.resolution === "dynamic";
        // An unresolved name carries no value of its own: its UnresolvedReference stands for it in the flows.
        if (ref.resolution === "unresolved") return { id: ref.target, shape: {} };
        if (!ref.v) {
            this.flow(ref.target, n.id, { kind: "value", certainty: dynamic ? "possible" : undefined, via: "REACHES" });
            // A global a direct eval may shadow (I5) keeps its models, possibly (`dyn`).
            return {
                id: n.id,
                shape: ref.global
                    ? { ext: { base: "global", name: ref.global, path: [], dyn: dynamic || undefined } }
                    : {},
            };
        }
        const v = ref.v;
        // The object read as a whole may be aliased or changed by whoever receives it (B3): its fields are no longer
        // known (stores through the alias reach its allocation sites, `objs`).
        const whole = !fieldUse(n);
        if (v.body === c.body) {
            const ds = s.defs(v.id) ?? [];
            this.defer(
                n.id,
                c,
                ds.map((d) => Pass.item(d, "REACHES")),
                { v, possible: dynamic, via: "REACHES" }
            );
            // Definitions made in other bodies (a called closure reassigning the variable, B2) may be the value too.
            const foreign = v.captured ? this.prev.foreign.get(v.id) : undefined;
            const shape = mergeShapes([
                ...ds.filter((d) => d.value).map((d) => noFields(d.shape)),
                ...(foreign ? [foreign] : []),
            ]);
            const fields = whole || foreign ? undefined : s.fields(v.id);
            if (whole) this.forget(n, s, c);
            return { id: n.id, shape: { ...shape, fields } };
        }
        this.defer(n.id, c, [], { v, captured: true, possible: dynamic, via: "REACHES" });
        const shape = this.prev.vars.get(v.id) ?? {};
        if (whole) this.escaping.add(v.id);
        return { id: n.id, shape: whole ? noFields(shape) : shape };
    }
    /** Forget the fields of an own variable whose object may change through code that is not tracked. */
    private forget(ast: JsNode, s: St, c: Ctx) {
        const v = ast.type === "Identifier" ? c.m.refs.get(ast.id)?.v : null;
        if (!v) return;
        // A variable shared with other bodies: flow-insensitively, in every body (from the next pass).
        if (v.captured || v.body !== c.body) this.escaping.add(v.id);
        if (v.body === c.body && s.fields(v.id)) s.set(v.id, s.defs(v.id)!, undefined);
    }
    private member(n: JsNode, s: St, c: Ctx): { val: Val; obj: Val } {
        const m = c.m;
        const objAst = m.kid(n, "object")!;
        const obj = objAst.type === "Super" ? { id: objAst.id, shape: {} } : this.expr(objAst, s, c);
        const key = memberKey(m, n);
        if (n.native.computed && key === null) {
            const sel = this.expr(m.kid(n, "property"), s, c);
            if (sel.id) this.flow(sel.id, n.id, { kind: "selector", via: "SELECTOR" });
        }
        const f = key === null ? undefined : obj.shape.fields?.get(key);
        if (f) {
            this.defer(
                n.id,
                c,
                f.map((d) => Pass.item(d, "PROPERTY", "value")),
                { via: "PROPERTY" }
            );
            const shape = mergeShapes(f.filter((d) => d.value).map((d) => d.shape));
            if (fieldUse(n)) return { val: { id: n.id, shape }, obj };
            // A nested object used as a whole may be aliased: its fields, kept in the field's definitions, are dropped.
            const v = objAst.type === "Identifier" ? m.refs.get(objAst.id)?.v : null;
            const fs = v && v.body === c.body ? s.fields(v.id) : undefined;
            if (v && (v.captured || v.body !== c.body) && f.some((d) => d.shape.fields)) this.escaping.add(v.id);
            if (v && fs && key !== null && f.some((d) => d.shape.fields)) {
                const nf = new Map(fs);
                nf.set(
                    key,
                    f.map((d) => ({ ...d, shape: noFields(d.shape) }))
                );
                s.set(v.id, s.defs(v.id)!, nf);
            }
            return { val: { id: n.id, shape: noFields(shape) }, obj };
        }
        if (obj.shape.ext) {
            const ext: ApiRef = { ...obj.shape.ext, path: [...obj.shape.ext.path, key ?? "*"] };
            const model = this.model(ext)?.member;
            const res = model ? model(this.api(n, ext, [], obj, s, c)) : null;
            // A process.env entry the analysed code may write (anywhere: B15): the inherited value is only possible.
            const written = this.envWritten(ext) || ext.dyn;
            if (res?.value)
                this.modelFlow(
                    res.value.id,
                    n.id,
                    { kind: res.value.kind, via: res.value.via, certainty: written ? "possible" : undefined },
                    c
                );
            if (res) return { val: { id: n.id, shape: res.shape ?? {} }, obj };
            this.flow(obj.id, n.id, { kind: "member", via: "PROPERTY" });
            return { val: { id: n.id, shape: { ext } }, obj };
        }
        this.flow(obj.id, n.id, { kind: "member", via: "PROPERTY" });
        return { val: { id: n.id, shape: {} }, obj };
    }
    private object(n: JsNode, s: St, c: Ctx): Val {
        const m = c.m;
        let fields: Fields = new Map();
        for (const p of m.kids(n, "properties")) {
            if (!p) continue;
            if (p.type === "SpreadElement") {
                const v = this.expr(m.kid(p, "argument"), s, c);
                this.flow(v.id, n.id, { kind: "store", via: "SPREAD" });
                // Its keys replace earlier ones; unknown keys may replace any.
                fields = v.shape.fields ? new Map([...fields, ...v.shape.fields]) : new Map();
                continue;
            }
            if (p.native.computed) this.expr(m.kid(p, "key"), s, c);
            const key = propertyKey(m, p);
            let val: Val;
            if (p.type === "ObjectMethod") {
                if (p.native.kind !== "method") {
                    if (key !== null)
                        fields.delete(key); // an accessor: its value is computed by code
                    else fields = new Map();
                    continue;
                }
                val = { id: p.id, shape: { fns: [m.functions.get(p.id)!] } };
            } else val = this.expr(m.kid(p, "value"), s, c);
            this.flow(val.id, n.id, { kind: "store", via: "PROPERTY" });
            const e = m.cjsProps.get(val.id);
            if (e) this.exportValue(e, val, c, m.cjsWeak.has(val.id));
            if (key === null) fields = new Map();
            else fields.set(key, [{ id: val.id, kind: "value", value: true, body: c.body, shape: val.shape }]);
        }
        return { id: n.id, shape: { fields, objs: [n.id] } };
    }
    private array(n: JsNode, s: St, c: Ctx): Val {
        const fields: Fields = new Map();
        let known = true;
        c.m.kids(n, "elements").forEach((e, i) => {
            if (!e) return;
            if (e.type === "SpreadElement") {
                const v = this.expr(c.m.kid(e, "argument"), s, c);
                this.flow(v.id, n.id, { kind: "store", via: "SPREAD" });
                known = false; // later indexes are not known
                return;
            }
            const v = this.expr(e, s, c);
            this.flow(v.id, n.id, { kind: "store", via: "ELEMENT" });
            if (known) fields.set(String(i), [{ id: v.id, kind: "value", value: true, body: c.body, shape: v.shape }]);
        });
        return { id: n.id, shape: { fields, objs: [n.id], prim: "array" } };
    }
    private update(n: JsNode, s: St, c: Ctx): Val {
        const arg = c.m.kid(n, "argument")!;
        if (arg.type === "Identifier") {
            const old = this.read(arg, s, c);
            this.flow(old.id, n.id, { kind: "transform", via: "OPERAND" });
            this.writeAt(arg, n, { id: n.id, shape: {} }, s, c);
        } else if (isMember(arg)) {
            const old = this.member(arg, s, c);
            this.flow(old.val.id, n.id, { kind: "transform", via: "OPERAND" });
            this.storeInto(arg, { id: n.id, shape: {} }, s, c, undefined, old.obj);
        } else this.expr(arg, s, c);
        return { id: n.id, shape: {} };
    }
    /** WRITES and the new definition (the operation node `def`) of an Identifier assignment target. */
    private writeAt(t: JsNode, opNode: JsNode, def: Val, s: St, c: Ctx) {
        const ref = c.m.refs.get(t.id);
        if (!ref) return;
        this.edge("WRITES", opNode.id, ref.target, { props: { access: t.id } });
        if (ref.v) this.gen(ref.v, { id: def.id, kind: "value", value: true, body: c.body, shape: def.shape }, s, c);
    }
    private assign(n: JsNode, s: St, c: Ctx): Val {
        const m = c.m;
        const operator = String(n.native.operator);
        const left = m.kid(n, "left")!;
        const right = m.kid(n, "right")!;
        if (operator === "=") {
            if (isMember(left)) {
                const obj = this.target(left, s, c);
                const r = this.expr(right, s, c);
                this.flow(r.id, n.id, { kind: "value", via: "ASSIGN" });
                this.storeInto(left, r, s, c, undefined, obj);
                const e = m.cjsWrites.get(n.id);
                if (e) this.exportValue(e, r, c, m.cjsWeak.has(n.id));
                return { id: n.id, shape: noFields(r.shape) };
            }
            const r = this.expr(right, s, c);
            this.flow(r.id, n.id, { kind: "value", via: "ASSIGN" });
            if (left.type === "Identifier") this.writeAt(left, n, { id: n.id, shape: r.shape }, s, c);
            else
                this.destructure(
                    left,
                    [{ id: n.id, kind: "value", via: "ASSIGN", value: true, body: c.body }],
                    r.shape,
                    n,
                    s,
                    c
                );
            // The assigned object now has a holder: `a = b = {…}` must not give both their own fields.
            return { id: n.id, shape: noFields(r.shape) };
        }
        const logical = operator === "&&=" || operator === "||=" || operator === "??=";
        const kind: FlowKind = logical ? "select" : "transform";
        const certainty = logical ? ("possible" as const) : undefined;
        const target = isMember(left) ? this.member(left, s, c) : null;
        const old = target ? target.val : this.expr(left, s, c);
        this.flow(old.id, n.id, { kind, certainty, via: "OPERAND" });
        const b = logical ? s.copy() : s;
        const r = this.expr(right, b, c);
        this.flow(r.id, n.id, { kind, certainty, via: "OPERAND" });
        if (logical) s.replace(St.merge(s, b));
        const val = { id: n.id, shape: logical ? mergeShapes([old.shape, r.shape], false) : {} };
        if (target) this.storeInto(left, val, s, c, undefined, target.obj);
        else if (left.type === "Identifier") {
            // A compound assignment both reads (above) and writes the variable.
            this.writeAt(left, n, val, s, c);
        }
        return val;
    }

    // ---- calls ----
    private call(n: JsNode, s: St, c: Ctx): Val {
        const m = c.m;
        const tagged = n.type === "TaggedTemplateExpression";
        const calleeAst = m.kid(n, tagged ? "tag" : "callee")!;
        let callee: Val;
        let receiver: Val | null = null;
        let key: string | null = null;
        if (isMember(calleeAst)) {
            const r = this.member(calleeAst, s, c);
            callee = r.val;
            receiver = r.obj;
            key = memberKey(m, calleeAst);
        } else if (calleeAst.type === "Super" || calleeAst.type === "Import") callee = { id: calleeAst.id, shape: {} };
        else callee = this.expr(calleeAst, s, c);
        const args: Arg[] = [];
        if (tagged) {
            const quasi = m.kid(n, "quasi")!;
            args.push({ val: { id: quasi.id, shape: {} }, ast: quasi, spread: false });
            for (const e of m.kids(quasi, "expressions"))
                if (e) args.push({ val: this.expr(e, s, c), ast: e, spread: false });
        } else
            for (const a of m.kids(n, "arguments")) {
                if (!a) continue;
                const spread = a.type === "SpreadElement";
                const ast = spread ? m.kid(a, "argument")! : a;
                args.push({ val: this.expr(ast, s, c), ast, spread });
            }
        // Values handed to code may be changed by it: their fields are no longer known.
        for (const a of args) this.forget(a.ast, s, c);

        if (n.type === "CallExpression" && isRequire(m, n)) {
            // `require` a direct eval may shadow (I5): the import is possible.
            const dyn = isDynamic(m, calleeAst);
            // Embedded github-script code calls the wrapper's require (GS3), not a CommonJS global.
            const req = m.wrappers.size
                ? this.external("wrapper", "require", "")
                : this.external("global", "require", "");
            this.edge("CALLS", n.id, req, {
                props: { certainty: dyn ? "possible" : "definite", model: true },
            });
            const site = m.imports.get(n.id);
            this.specifier(site, args[0]?.val.id);
            // B19: in a require cycle the importer may get the module's exports object before it is complete (even the
            // object a later `module.exports =` replaces): neither its fields nor the functions it becomes are known.
            const cycle = !!site && this.cyclic.has(site.ast.id);
            const shape = site ? this.importValue(site, "*", n.id, dyn || cycle) : {};
            return { id: n.id, shape: cycle ? {} : shape };
        }
        const fns = callee.shape.fns;
        if (fns?.length) {
            const viaParam = calleeAst.type === "Identifier" && m.refs.get(calleeAst.id)?.v?.kind === "param";
            // A method using `this` may change its receiver (`this.k = v`, `Object.assign(this, …)`, `self = this`):
            // the receiver's fields are no longer known (B3).
            if (receiver && fns.some((f) => this.usesThis.has(f.id))) this.forget(m.kid(calleeAst, "object")!, s, c);
            return this.invoke(n, fns, args, viaParam, n.type === "NewExpression", false, receiver);
        }
        if (n.type === "NewExpression" && callee.shape.cls) {
            const ctor = callee.shape.cls.module.ctors.get(callee.shape.cls.ast.id);
            if (ctor) return this.invoke(n, [ctor], args, false, true);
            const reason = "a class without a constructor (its implicit constructor has no code)";
            this.unresolved(n, calleeAst, args, receiver, reason);
            return { id: n.id, shape: {} };
        }
        if ((key === "call" || key === "apply") && receiver?.shape.fns?.length) {
            const rest = args.slice(1);
            const shifted = key === "call" ? rest : rest.slice(0, 1).map((a) => ({ ...a, spread: true }));
            return this.invoke(n, receiver.shape.fns, shifted, false, false);
        }
        if (callee.shape.ext) {
            const ext = callee.shape.ext;
            const res = this.model(ext)?.call?.(this.api(n, ext, args, receiver, s, c)) ?? null;
            const target = this.external(ext.base, ext.name, ext.path.join("."));
            const certainty = ext.dyn ? "possible" : "definite";
            this.edge("CALLS", n.id, target, { props: { certainty, model: res ? true : undefined } });
            if (!res) this.opaque(n, args, receiver, `${apiName(ext)}: ${unmodelled(ext)}`);
            // octokit.paginate(endpoint, params) calls the endpoint method it is given (@octokit/plugin-paginate-rest).
            const page = args[0]?.val.shape.ext;
            if (ext.base === "wrapper" && ext.name === "octokit" && /^paginate(\.iterator)?$/.test(ext.path.join(".")))
                if (page?.base === "wrapper" && page.name === "octokit" && page.path.length > 1)
                    this.edge("CALLS", n.id, this.external("wrapper", "octokit", page.path.join(".")), {
                        props: { certainty, callback: true },
                    });
            return { id: n.id, shape: res?.shape ?? {} };
        }
        if (receiver && key !== null && Object.hasOwn(METHODS, key) && !receiver.shape.fields?.has(key)) {
            // The builtin method of that name, with certainty when the receiver is known to be a string / array /
            // promise; else a guess (a class may have its own `map`, B7): possible, and the receiver and arguments
            // also reach an OpaqueCall (whatever the method really is).
            const known = methodOf(receiver.shape.prim, key);
            const objAst = m.kid(calleeAst, "object")!;
            this.edge("CALLS", n.id, this.external("method", key, ""), {
                props: { certainty: known ? "definite" : "possible", model: true },
            });
            // Even a known builtin may change the receiver or hand out its (nested) elements: its fields are dropped.
            this.forget(objAst, s, c);
            if (!known)
                this.opaque(
                    n,
                    args,
                    receiver,
                    `${displayName(m, calleeAst)}: a method of a value whose type is not tracked (taken as the builtin ${key}, possibly)`
                );
            const shape = this.transfer(n, METHODS[key], args, receiver, objAst, s, c, !known);
            return { id: n.id, shape: { ...shape, prim: known?.result ?? undefined } };
        }
        if (receiver) this.forget(m.kid(calleeAst, "object")!, s, c);
        this.unresolved(n, calleeAst, args, receiver, this.why(calleeAst, c));
        return { id: n.id, shape: {} };
    }
    private why(callee: JsNode, c: Ctx): string {
        const name = displayName(c.m, callee);
        if (callee.type === "Identifier") {
            const ref = c.m.refs.get(callee.id);
            if (ref?.resolution === "unresolved") return `${name}: not declared and not a Node.js global`;
            if (ref?.v?.kind === "param")
                return `${name}: a parameter not bound to a known function by every analysed call`;
            return `${name}: its value is not a statically known function`;
        }
        if (isMember(callee)) return `${name}: a method of a value whose type is not tracked`;
        return `${name}: a computed callee`;
    }
    private unresolved(n: JsNode, callee: JsNode, args: Arg[], receiver: Val | null, reason: string) {
        const u = this.sem(
            "UnresolvedReference",
            n,
            "callee",
            { kind: "callee", reason },
            displayName(this.moduleOf(n), callee),
            "reference"
        );
        this.edge("CALLS", n.id, u, { props: { certainty: "definite" } });
        this.opaque(n, args, receiver, reason);
    }
    private moduleOf(n: JsNode): JsModule {
        return this.byFile.get(this.g.node(n.id).file!)!;
    }
    /** The boundary of an unknown call: arguments (and the receiver) end here; the call's result has no inflow. */
    private opaque(n: JsNode, args: Arg[], receiver: Val | null, reason: string): string {
        const m = this.moduleOf(n);
        const callee = m.kid(n, n.type === "TaggedTemplateExpression" ? "tag" : "callee")!;
        const id = this.sem(
            "OpaqueCall",
            n,
            "call",
            { callee: displayName(m, callee), reason },
            displayName(m, callee)
        );
        for (const a of args)
            if (a.val.id) this.flow(a.val.id, id, { kind: "value", via: "ARGUMENT", channel: "argument" });
        if (receiver?.id) this.flow(receiver.id, id, { kind: "value", via: "RECEIVER", channel: "receiver" });
        return id;
    }
    /** A call of known functions: CALLS, arguments into parameters (call enter), returned values into the call (exit). */
    private invoke(
        n: JsNode,
        fns: Fn[],
        args: Arg[],
        viaParam: boolean,
        isNew: boolean,
        callback = false,
        receiver: Val | null = null
    ): Val {
        const possible = fns.length > 1 || viaParam;
        // `this` of the call: the constructed object, or the receiver's objects (their `this.k = v` stores, finishThis).
        const objs = isNew ? [n.id] : receiver?.shape.objs;
        if (objs?.length) this.thisCalls.push({ site: n.id, fns, objs });
        for (const f of fns) {
            this.edge("CALLS", n.id, f.id, {
                props: { certainty: possible ? "possible" : "definite", callback: callback || undefined },
            });
            this.site(f, n.id);
            this.bind(f, args, n.id, possible);
            if (f.generator && !isNew) this.genCalls.push({ site: n.id, f });
            if (isNew) continue; // the result is the new object (`this` is not modelled)
            for (const r of f.returns)
                this.flow(r.id, n.id, {
                    kind: "value",
                    certainty: possible || f.returns.length > 1 ? "possible" : undefined,
                    via: "RETURNS",
                    call: "exit",
                    site: n.id,
                });
        }
        const shape: Shape = isNew
            ? { objs: [n.id] }
            : fns.every((f) => f.async)
              ? { prim: "promise" } // an async function's call is its promise
              : mergeShapes(
                    fns.map((f) => this.prev.rets.get(f.id) ?? {}),
                    false
                );
        return { id: n.id, shape };
    }
    private bind(f: Fn, args: Arg[], site: string, possible: boolean) {
        const enter = (from: string, to: string, kind: FlowKind, weak: boolean) =>
            this.flow(from, to, {
                kind,
                certainty: possible || weak ? "possible" : undefined,
                via: "ARGUMENT",
                call: "enter",
                site,
            });
        const rest = f.params.find((p) => p.rest);
        let spread = -1;
        args.forEach((a, i) => {
            if (!a.val.id) return;
            if (f.args) enter(a.val.id, f.args.id, "store", true);
            if (a.spread) {
                if (spread < 0) spread = i;
                for (const p of f.params) if (p.idx >= i) enter(a.val.id, p.id, p.rest ? "store" : "member", true);
                return;
            }
            if (rest && i >= rest.idx) return enter(a.val.id, rest.id, "store", true);
            const p = f.params[i];
            if (p) enter(a.val.id, p.id, "value", spread >= 0 || p.dflt !== null);
        });
        // Functions passed as arguments, for calls through the parameter (all-or-nothing over every analysed call).
        for (const p of f.params) {
            if (p.rest || p.target.type !== "Identifier") continue;
            const a = spread >= 0 && p.idx >= spread ? null : args[p.idx];
            if (!a && spread < 0) continue; // not passed: undefined, never called successfully
            const fns = a && !a.spread ? a.val.shape.fns : undefined;
            const had = this.params.get(p.id);
            this.params.set(
                p.id,
                had === null || !fns ? null : [...new Map([...(had ?? []), ...fns].map((x) => [x.id, x])).values()]
            );
        }
    }
    /** A model's flow: between a process node and code in a function body it crosses the functions' invocations
     * (`call: enter` into the body, `exit` out of it, with their sites), as a module variable read in a function. */
    private modelFlow(from: string, to: string, p: FlowProps, c: Ctx) {
        const into = this.declared.has(from);
        if (c.body === c.m.root || (!into && !this.declared.has(to))) return this.flow(from, to, p);
        this.sited.push({ from, to, p, d: into ? c.m.root : c.body, r: into ? c.body : c.m.root });
    }
    private declare(m: JsModule, type: string, qual: string, props: Record<string, unknown>, name?: string | null) {
        const id = nodeId(type, LANGUAGE, m.file, qual);
        this.node({
            id,
            layer: "semantic",
            language: LANGUAGE,
            type,
            file: m.file,
            loc: locOf(this.g, m.root.id),
            name,
            props,
        });
        this.edge("DERIVED_FROM", id, m.root.id);
        this.declared.add(id);
        return id;
    }
    private model(ext: ApiRef) {
        if (ext.base === "wrapper") return undefined; // explicitly unmodelled (WRAPPER_APIS)
        return (ext.base === "global" ? this.models.globals : this.models.modules).get(ext.name);
    }
    private api(n: JsNode, base: ApiRef, args: Arg[], receiver: Val | null, s: St, c: Ctx): ModelApi {
        const recvAst = receiver && isMember(c.m.kid(n, "callee")) ? c.m.kid(c.m.kid(n, "callee")!, "object") : null;
        return {
            module: c.m,
            node: n,
            base,
            args: args.map((a) => ({ id: a.val.id, ast: a.ast, spread: a.spread, shape: a.val.shape })),
            receiver: receiver?.id ?? null,
            flow: (from, to, p) => this.modelFlow(from, to, base.dyn ? { ...p, certainty: "possible" } : p, c),
            semantic: (type, ast, qual, props, name) => this.sem(type, ast, qual, props ?? {}, name),
            edge: (rel, from, to, o) => this.edge(rel, from, to, o),
            opaque: (reason) => this.opaque(n, args, receiver, reason),
            transfer: (t) => void this.transfer(n, t, args, receiver, recvAst, s, c, !!base.dyn),
            declare: (type, qual, props, name) => this.declare(c.m, type, qual, props ?? {}, name),
            callback: (i, values, p) => {
                const cb = args[i];
                if (!cb?.val.shape.fns?.length || cb.spread) return false;
                for (const f of cb.val.shape.fns) {
                    this.edge("CALLS", n.id, f.id, {
                        props: { certainty: cb.val.shape.fns.length > 1 ? "possible" : "definite", callback: true },
                    });
                    this.site(f, n.id);
                    values.forEach((v, j) => {
                        const prm = f.params[j];
                        if (v && prm) this.flow(v, prm.id, { ...p, certainty: "possible", call: "enter", site: n.id });
                    });
                    for (const prm of f.params) if (prm.target.type === "Identifier") this.params.set(prm.id, null);
                }
                return true;
            },
        };
    }
    /** Apply a value-transfer row at call `n`; returns the result's shape (of the value-kind inputs). */
    /** `weak`: the row is a guess (an untyped receiver): its flows and callback calls are possible. */
    private transfer(
        n: JsNode,
        t: Transfer,
        args: Arg[],
        receiver: Val | null,
        recvAst: JsNode | null,
        s: St,
        c: Ctx,
        weak = false
    ): Shape {
        const certainty = weak ? ("possible" as const) : undefined;
        const shapes: Shape[] = [];
        if (t.receiver && receiver?.id) {
            this.flow(receiver.id, n.id, { kind: t.receiver, certainty, via: "RECEIVER" });
            if (t.receiver === "value") shapes.push(receiver.shape);
        }
        args.forEach((a, i) => {
            const kind = typeof t.args === "string" ? t.args : t.args?.[i];
            if (!kind || !a.val.id) return;
            const k = a.spread && kind === "value" ? "member" : kind;
            this.flow(a.val.id, n.id, { kind: k, certainty, via: "ARGUMENT" });
            if (kind === "value" && !a.spread) shapes.push(a.val.shape);
        });
        // The changed object: the receiver (push), or an argument (Object.assign's target): the other arguments are
        // stored into its variable (a new definition) and into the objects it may be (aliases, B3).
        const into = t.mutates === true ? { ast: recvAst, val: receiver } : null;
        const arg = typeof t.mutates === "number" ? args[t.mutates] : undefined;
        const target = into ?? (arg && !arg.spread ? { ast: arg.ast, val: arg.val } : null);
        const stored = args.filter((a) => a !== arg && a.val.id);
        for (const a of stored) this.storeObjs(a.val.id, target?.val?.shape.objs);
        if (target?.ast?.type === "Identifier") {
            const tAst = target.ast;
            const v = c.m.refs.get(tAst.id)?.v;
            if (v) {
                for (const a of stored) this.flow(a.val.id, tAst.id, { kind: "store", certainty, via: "ARGUMENT" });
                const ds = v.body === c.body ? (s.defs(v.id) ?? []) : [];
                this.gen(
                    v,
                    {
                        id: tAst.id,
                        kind: "value",
                        value: true,
                        body: c.body,
                        shape: mergeShapes(
                            ds.map((d) => d.shape),
                            false
                        ),
                    },
                    s,
                    c
                );
            }
        }
        const cb = t.callback && args[t.callback.arg];
        // A callback that is not a known function (`.map(decodeURIComponent)`, `.then(handler)`): what it does with
        // the elements is unknown: the receiver and arguments end at an OpaqueCall (B8), never silently. (A string is
        // `replace`'s replacement text, not a callback.)
        if (t.callback && cb && (!cb.val.shape.fns?.length || cb.spread) && cb.val.shape.prim !== "string")
            this.opaque(n, args, receiver, `${displayName(c.m, cb.ast)}: a callback that is not a known function`);
        if (t.callback && cb?.val.shape.fns?.length && !cb.spread) {
            const k = t.callback;
            for (const f of cb.val.shape.fns) {
                const possible = cb.val.shape.fns.length > 1 || weak;
                this.edge("CALLS", n.id, f.id, {
                    props: { certainty: possible ? "possible" : "definite", callback: true },
                });
                this.site(f, n.id);
                const enter = (from: string | undefined, idx: number | undefined, kind: FlowKind, via: string) => {
                    const p = idx === undefined ? undefined : f.params[idx];
                    if (from && p)
                        this.flow(from, p.id, { kind, certainty: "possible", via, call: "enter", site: n.id });
                    if (p && p.target.type === "Identifier") this.params.set(p.id, null);
                };
                enter(k.source === undefined ? receiver?.id : args[k.source]?.val.id, k.elem, "member", "ELEMENT");
                enter(receiver?.id, k.value, "value", "ARGUMENT");
                if (k.acc !== undefined) {
                    enter(k.init === undefined ? undefined : args[k.init]?.val.id, k.acc, "value", "ARGUMENT");
                    for (const r of f.returns) enter(r.id, k.acc, "value", "RETURNS");
                }
                if (k.ret)
                    for (const r of f.returns)
                        this.flow(r.id, n.id, {
                            kind: k.ret,
                            certainty: "possible",
                            via: "RETURNS",
                            call: "exit",
                            site: n.id,
                        });
            }
        }
        return mergeShapes(shapes, false);
    }
}

// Consumers that only look at a value (compare, stringify, test, iterate, discard): the object is not aliased.
const LOOKS = new Set(["BinaryExpression", "TemplateLiteral", "ExpressionStatement", "SwitchCase", "SwitchStatement"]);
const TESTED = new Set(["IfStatement", "WhileStatement", "DoWhileStatement", "ForStatement", "ConditionalExpression"]);
/** A read of an object's parts or a use that cannot alias or change it (B3): its fields stay known. Anything else
 * (an assignment, argument, return, property value, `this` of a call …) uses the object as a whole. */
function fieldUse(n: JsNode): boolean {
    const p = n.parent;
    if (!p) return false;
    if (isMember(p)) return true; // `o.k` (a read, a store target or a method callee: calls handle `this`), `x[o]`
    if (LOOKS.has(p.type) || (p.type === "UnaryExpression" && p.native.operator !== "delete")) return true;
    if (TESTED.has(p.type)) return n.key === "test";
    // Destructuring, spreading and iterating hand out parts, but a part may be a nested object shared with the copy.
    if (p.type === "ForInStatement") return n.key === "right"; // only the keys
    return false;
}

/** The unshadowed global `process`. */
const isProcess = (m: JsModule, n: JsNode | null) => n?.type === "Identifier" && m.refs.get(n.id)?.global === "process";
/** The environment entry a member target `process.env.X` / `process.env[k]` names (`@` when computed), else null. */
function envWrite(m: JsModule, t: JsNode): string | null {
    const o = m.kid(t, "object");
    if (!isMember(o) || memberKey(m, o!) !== "env" || !isProcess(m, m.kid(o!, "object"))) return null;
    return memberKey(m, t) ?? "@";
}
const apiName = (e: ApiRef) => [e.name, ...e.path].join(".");
/** Why a call of an API has no model: a github-script wrapper parameter's API (GS2, GS4: the GitHub API client's
 * requests are an unknown effect), or any other external API. */
const unmodelled = (e: ApiRef) =>
    e.base !== "wrapper"
        ? "external API without a model"
        : e.name === "octokit" || e.name === "getOctokit"
          ? "a GitHub API request through the github-script API client: an unknown effect, not modelled (GS4)"
          : "a github-script wrapper API, not modelled (GS2)";
/** A short display name of a callee: `a.b.c`, `this.x`, `f()`, `[computed]`. */
export function displayName(m: JsModule, n: JsNode, depth = 0): string {
    if (depth > 4) return "…";
    if (n.type === "Identifier") return String(n.native.name);
    if (n.type === "ThisExpression") return "this";
    if (n.type === "Super") return "super";
    if (isMember(n)) {
        const key = memberKey(m, n);
        return `${displayName(m, m.kid(n, "object")!, depth + 1)}${key === null ? "[…]" : `.${key}`}`;
    }
    if (CALLS.has(n.type))
        return `${displayName(m, m.kid(n, n.type === "TaggedTemplateExpression" ? "tag" : "callee")!, depth + 1)}()`;
    if (FUNCTION_TYPES.has(n.type)) return "(function)";
    return `(${n.type})`;
}

/** Semantics and data flow of every parsed JavaScript file of the repository. `resolve`: module resolution (default:
 * exact repository paths, see resolve.ts); `models`: API models (default: the builtin table). */
export function analyzeJavaScript(
    g: Graph,
    files: JsFileResult[],
    o: { resolve?: Resolver; models?: ModelRegistry } = {}
): JsAnalysis {
    const parsed = files.filter((f) => f.root !== null);
    const modules = parsed.map((f) => moduleSemantics(g, f));
    const resolve = o.resolve ?? defaultResolver(new Map(parsed.map((f) => [f.file, f.fileId])));
    linkModules(g, modules, resolve);
    const models = o.models ?? builtinModels();
    const flow = javascriptDataflow(g, modules, models);
    return {
        modules: modules.map((m) => ({
            file: m.file,
            fileId: m.fileId,
            module: m.id,
            format: m.format,
            functions: [...m.functions.values()].map((f) => ({ id: f.id, ast: f.ast.id, name: f.name })),
            exports: [...m.exports.values()].map((e) => ({ id: e.id, name: e.name })),
            imports: [...m.imports.values()].map((i) => ({
                ast: i.ast.id,
                kind: i.kind,
                specifier: i.specifier,
                target: i.target,
            })),
            semantics: m,
        })),
        models,
        resolve,
        ...flow,
    };
}

/** What later stages need of one module: its identity, functions, exports and imports, and the full semantic model. */
export type JsModuleAnalysis = {
    file: string;
    fileId: string;
    module: string;
    format: JsModule["format"];
    functions: { id: string; ast: string; name: string | null }[];
    exports: { id: string; name: string }[];
    imports: { ast: string; kind: string; specifier: string | null; target: string }[];
    semantics: JsModule;
};
export type JsAnalysis = { modules: JsModuleAnalysis[]; models: ModelRegistry; resolve: Resolver } & JsFlowResult;
