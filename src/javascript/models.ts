// API models for the JavaScript data flow (Phase 6): the hook interface later stages plug Node.js / toolkit models
// into (Stage 5–7), and the builtin value-transfer table of Stage 4. A model describes value semantics only: which
// inputs become part of which result, and how (FlowKind). No source / sink / sanitizer judgement: encoders, hashing,
// JSON and path functions are `transform`.
import type { FlowKind } from "../gha/dataflow.js";
import type { Rel } from "../schema.js";
import type { JsNode } from "./frontend.js";
import type { Fn, JsModule } from "./semantics.js";

/** What an expression's value is known to be, beyond its flows: the functions it may be (all of them, or unknown),
 * its static-key fields (object / array literal, module namespace), the external API it is (a global or an imported
 * module, with the member path read from it), the class it is and the objects it may be (allocation sites). */
export type Shape = {
    fns?: Fn[];
    fields?: Fields;
    ext?: ApiRef;
    cls?: { ast: JsNode; module: JsModule };
    objs?: string[]; // the object / array literals and `new` expressions it may be (stores through aliases reach them)
    prim?: Prim; // a builtin type it is known to have (selects builtin methods by name with certainty)
};
export type Prim = "string" | "array" | "promise";
/** A definition: the node whose value it is, how it relates to the variable's value (a property store keeps the old
 * value: `store`), whether there is a value at all (`let x;`), and the body it was made in (for invocation sites). */
export type Def = { id: string; kind: FlowKind; value: boolean; certainty?: "possible"; body?: JsNode; shape: Shape };
export type Fields = Map<string, Def[]>;
/** An external API: a Node.js global (`process`, `JSON`) or an imported module specifier (`fs`, `node:path`,
 * `@actions/core`), and the static member path read from it (`["env", "X"]`; `*` for a computed key). */
export type ApiRef = { base: "global" | "module" | "wrapper"; name: string; path: string[]; dyn?: true }; // dyn: a direct eval may shadow the global

/** actions/github-script v9.0.0: the API each wrapper parameter is (GS2). The bundled toolkit is modelled where it
 * behaves as the Phase 6 models do: @actions/core 1.10.1 (S2.1), the @actions/github 9.1.0 context (S2.2: no refName /
 * refType), @actions/exec 1.1.1 (S2.3: only line-listener splitting differs, not modelled). `wrapper`: an explicitly
 * unmodelled API (the API client, GS4; glob and io; the bundle's own require, GS16), never looked up in the models.
 * `require` is handled as an import where it is called (GS3, GS15). */
export const WRAPPER_APIS: Record<string, { api: ApiRef; rule: string[] }> = {
    require: { api: { base: "wrapper", name: "require", path: [] }, rule: ["GS3", "GS15"] },
    __original_require__: { api: { base: "wrapper", name: "__original_require__", path: [] }, rule: ["GS16"] },
    github: { api: { base: "wrapper", name: "octokit", path: [] }, rule: ["GS4"] },
    octokit: { api: { base: "wrapper", name: "octokit", path: [] }, rule: ["GS2", "GS4"] },
    getOctokit: { api: { base: "module", name: "@actions/github", path: ["getOctokit"] }, rule: ["GS2"] }, // makes a client as `github`
    context: { api: { base: "module", name: "@actions/github", path: ["context"] }, rule: ["GS6", "S2.2"] },
    core: { api: { base: "module", name: "@actions/core", path: [] }, rule: ["GS7", "S2.1"] },
    exec: { api: { base: "module", name: "@actions/exec", path: [] }, rule: ["GS7", "S2.3"] },
    glob: { api: { base: "wrapper", name: "@actions/glob", path: [] }, rule: ["GS7"] },
    io: { api: { base: "wrapper", name: "@actions/io", path: [] }, rule: ["GS7"] },
};

export type FlowProps = {
    kind: FlowKind;
    via: string;
    certainty?: "possible";
    channel?: string;
    call?: "enter" | "exit";
    site?: string;
    [k: string]: unknown;
};
export type ModelArg = { id: string; ast: JsNode; spread: boolean; shape: Shape };
/** A value-transfer row: receiver / arguments into the call's result, a callback's parameters bound from the receiver
 * elements (`elem`) or an accumulator (`acc`, with argument `init`), the callback's return into the result (`ret`),
 * and the other arguments stored into the receiver's or an argument's variable (`mutates`: push, Object.assign). */
export type Transfer = {
    receiver?: FlowKind;
    args?: FlowKind | Partial<Record<number, FlowKind>>;
    // `source`: the argument whose elements the callback receives, when not the receiver (`Array.from(x, f)`).
    callback?: {
        arg: number;
        elem?: number;
        acc?: number;
        init?: number;
        ret?: FlowKind;
        value?: number;
        source?: number;
    };
    mutates?: true | number; // true: the receiver; a number: that argument (Object.assign's target)
    result?: Prim; // the builtin type of the result
};
/** Everything a model sees and may do at one call or member read. A model is called once per analysis pass (the passes
 * repeat until function summaries are stable) and must be deterministic: node creation and flows are buffered with the
 * pass, only the last pass is kept, and identical effects are de-duplicated. */
export interface ModelApi {
    module: JsModule;
    /** The CallExpression / NewExpression / MemberExpression being modelled. */
    node: JsNode;
    base: ApiRef;
    /** Call arguments (empty for a member read), each with the node carrying its value. */
    args: ModelArg[];
    /** The receiver's value node (`fs` in `fs.readFileSync(…)`), if a member call / read. */
    receiver: string | null;
    flow(from: string, to: string, p: FlowProps): void;
    /** A semantic node DERIVED_FROM `ast`, id `nodeId(type, "javascript", ast.id, qual)`. */
    semantic(type: string, ast: JsNode, qual: string, props?: Record<string, unknown>, name?: string | null): string;
    edge(rel: Rel, from: string, to: string, o?: { key?: string; idx?: number; props?: Record<string, unknown> }): void;
    /** The default for an unknown call: an OpaqueCall boundary receiving the arguments (and receiver). */
    opaque(reason: string): string;
    /** Apply a value-transfer row (callbacks included). */
    transfer(t: Transfer): void;
    /** A node of the module's process (ProcessArgument, EnvironmentEntry, StandardStream): id `nodeId(type,
     * "javascript", module file, qual)`, DERIVED_FROM the module's Program (Module DECLARES stays for Exports). */
    declare(type: string, qual: string, props?: Record<string, unknown>, name?: string | null): string;
    /** Call the function(s) argument `arg` may be with `values[i]` (a node id, or null) as parameter i (`call: enter`,
     * site = this call, `possible`: a callback runs when the API decides). False when it is not a known function. */
    callback(arg: number, values: (string | null)[], p: { kind: FlowKind; via: string }): boolean;
}
/** A handled call or member read: the shape of its result and, for a member read, the node whose value it is (the
 * caller adds the flow, so destructuring `const [a] = …` binds the same source). Other flows go through the api. */
export type ModelResult = { shape?: Shape; value?: { id: string; kind: FlowKind; via: string } };
export type JsModel = {
    call?: (api: ModelApi) => ModelResult | null;
    member?: (api: ModelApi) => ModelResult | null;
};
/** Models by global name and by module specifier. Lookup happens only for values that resolve to the unshadowed global
 * or to an import / require of the specifier, never by a bare function or method name. */
export type ModelRegistry = { globals: Map<string, JsModel>; modules: Map<string, JsModel> };

const T = "transform" as const;
/** Builtin functions of globals, by `global.member…` path. ECMA-262 2025 (https://tc39.es/ecma262/2025/): §19.2
 * global functions, §20.1.2 Object, §22.1 String, §23.1.2 Array, §25.5 JSON, §27.2.4 Promise, §21.3 Math, §21.1
 * Number; Node.js Buffer (https://nodejs.org/docs/latest-v22.x/api/buffer.html). */
export const GLOBAL_FUNCTIONS: Record<string, Transfer> = {
    String: { args: { 0: T }, result: "string" },
    Number: { args: { 0: T } },
    Boolean: { args: { 0: "predicate" } },
    BigInt: { args: { 0: T } },
    parseInt: { args: { 0: T } },
    parseFloat: { args: { 0: T } },
    isNaN: { args: { 0: "predicate" } },
    isFinite: { args: { 0: "predicate" } },
    encodeURIComponent: { args: { 0: T }, result: "string" },
    encodeURI: { args: { 0: T }, result: "string" },
    decodeURIComponent: { args: { 0: T }, result: "string" },
    decodeURI: { args: { 0: T }, result: "string" },
    escape: { args: { 0: T }, result: "string" },
    unescape: { args: { 0: T }, result: "string" },
    atob: { args: { 0: T }, result: "string" },
    btoa: { args: { 0: T }, result: "string" },
    structuredClone: { args: { 0: "value" } },
    "JSON.parse": { args: { 0: T } },
    "JSON.stringify": { args: { 0: T }, result: "string" },
    "Object.keys": { args: { 0: T }, result: "array" },
    "Object.values": { args: { 0: "member" }, result: "array" },
    "Object.entries": { args: { 0: "member" }, result: "array" },
    "Object.fromEntries": { args: { 0: "member" } },
    "Object.assign": { args: { 0: "value", 1: "store", 2: "store", 3: "store", 4: "store" }, mutates: 0 },
    "Object.freeze": { args: { 0: "value" } },
    "Array.from": { args: { 0: "member" }, callback: { arg: 1, elem: 0, source: 0, ret: "store" }, result: "array" },
    "Array.of": { args: "store", result: "array" },
    "Array.isArray": { args: { 0: "predicate" } },
    "Promise.resolve": { args: { 0: "value" }, result: "promise" },
    "Promise.all": { args: { 0: "member" }, result: "promise" },
    "Promise.allSettled": { args: { 0: "member" }, result: "promise" },
    "Promise.race": { args: { 0: "member" }, result: "promise" },
    "Promise.any": { args: { 0: "member" }, result: "promise" },
    "Number.parseInt": { args: { 0: T } },
    "Number.parseFloat": { args: { 0: T } },
    "Number.isInteger": { args: { 0: "predicate" } },
    "String.raw": { args: T, result: "string" },
    "String.fromCharCode": { args: T, result: "string" },
    "Buffer.from": { args: { 0: T } },
    "Buffer.concat": { args: { 0: T } },
    "Buffer.byteLength": { args: { 0: "size" } },
    ...Object.fromEntries(
        "abs ceil floor round trunc sign max min pow sqrt cbrt hypot log log2 log10 exp"
            .split(" ")
            .map((f) => [`Math.${f}`, { args: T }])
    ),
};
/** Functions of builtin modules, by `specifier.member` (`node:` prefix stripped). Node.js path
 * (https://nodejs.org/docs/latest-v22.x/api/path.html): every argument's text ends up in the result. */
export const MODULE_FUNCTIONS: Record<string, Transfer> = Object.fromEntries(
    ["", "posix.", "win32."].flatMap((ns) =>
        "join resolve normalize relative dirname basename extname format toNamespacedPath"
            .split(" ")
            .map((f) => [`path.${ns}${f}`, { args: T }])
    )
);
/** Methods by name, for a receiver that is not a known function, object literal, module namespace or API.
 * String.prototype (ECMA-262 §22.1.3), Array.prototype (§23.1.3), Promise.prototype (§27.2.5),
 * Object.prototype.toString. Names shared by strings and arrays (slice, concat, at, includes) have one row that fits
 * both. Applied with certainty only to a receiver known to be a string / array / promise that has the method
 * (methodOf); for any other receiver the row is a guess (possible, plus an OpaqueCall: the value may be an object with
 * its own method of that name). */
export const METHODS: Record<string, Transfer> = {
    ...Object.fromEntries(
        "toUpperCase toLowerCase toLocaleUpperCase toLocaleLowerCase trim trimStart trimEnd normalize repeat split toString toWellFormed"
            .split(" ")
            .map((m) => [m, { receiver: T }])
    ),
    ...Object.fromEntries(
        "slice substring substr charAt at match matchAll".split(" ").map((m) => [m, { receiver: "member" }])
    ),
    concat: { receiver: T, args: T },
    padStart: { receiver: T, args: { 1: T } },
    padEnd: { receiver: T, args: { 1: T } },
    replace: { receiver: T, args: { 1: T }, callback: { arg: 1, elem: 0, ret: T } },
    replaceAll: { receiver: T, args: { 1: T }, callback: { arg: 1, elem: 0, ret: T } },
    includes: { receiver: "predicate", args: { 0: "predicate" } },
    startsWith: { receiver: "predicate", args: { 0: "predicate" } },
    endsWith: { receiver: "predicate", args: { 0: "predicate" } },
    join: { receiver: T, args: { 0: T } },
    map: { callback: { arg: 0, elem: 0, ret: "store" } },
    flatMap: { callback: { arg: 0, elem: 0, ret: "member" } },
    filter: { receiver: "member", callback: { arg: 0, elem: 0 } },
    find: { receiver: "member", callback: { arg: 0, elem: 0 } },
    findLast: { receiver: "member", callback: { arg: 0, elem: 0 } },
    forEach: { callback: { arg: 0, elem: 0 } },
    some: { callback: { arg: 0, elem: 0, ret: "predicate" } },
    every: { callback: { arg: 0, elem: 0, ret: "predicate" } },
    reduce: { args: { 1: "select" }, callback: { arg: 0, acc: 0, elem: 1, init: 1, ret: "value" } },
    reduceRight: { args: { 1: "select" }, callback: { arg: 0, acc: 0, elem: 1, init: 1, ret: "value" } },
    sort: { receiver: "value", mutates: true },
    reverse: { receiver: "value", mutates: true },
    flat: { receiver: "member" },
    toSorted: { receiver: "member" },
    toReversed: { receiver: "member" },
    pop: { receiver: "member", mutates: true },
    shift: { receiver: "member", mutates: true },
    values: { receiver: "member" },
    entries: { receiver: "member" },
    push: { mutates: true },
    unshift: { mutates: true },
    then: { callback: { arg: 0, value: 0, ret: "value" } },
    catch: { receiver: "select", callback: { arg: 0, ret: "select" } },
    finally: { receiver: "value" },
};

const STRING_METHODS = new Set(
    "toUpperCase toLowerCase toLocaleUpperCase toLocaleLowerCase trim trimStart trimEnd normalize repeat split toString toWellFormed slice substring substr charAt at match matchAll concat padStart padEnd replace replaceAll includes startsWith endsWith".split(
        " "
    )
);
const ARRAY_METHODS = new Set(
    "slice at concat includes join map flatMap filter find findLast forEach some every reduce reduceRight sort reverse flat toSorted toReversed pop shift values entries push unshift toString".split(
        " "
    )
);
const PROMISE_METHODS = new Set(["then", "catch", "finally"]);
const PREDICATES = new Set(["includes", "startsWith", "endsWith", "some", "every"]);
/** METHODS rows apply with certainty only to a receiver of a known builtin type that has the method; the result's
 * type (null: unknown or not a string / array / promise). */
export function methodOf(prim: Prim | undefined, key: string): { result: Prim | null } | null {
    if (prim === "string" && STRING_METHODS.has(key))
        return { result: key === "split" ? "array" : key.startsWith("match") || PREDICATES.has(key) ? null : "string" };
    if (prim === "array" && ARRAY_METHODS.has(key)) {
        if (key === "join" || key === "toString") return { result: "string" };
        const same = "map flatMap filter slice concat flat toSorted toReversed sort reverse".split(" ");
        return { result: same.includes(key) ? "array" : null };
    }
    if (prim === "promise" && PROMISE_METHODS.has(key)) return { result: "promise" };
    return null;
}

/** The builtin registry: GLOBAL_FUNCTIONS and MODULE_FUNCTIONS as models. node-models.ts adds process, console, fs,
 * child_process, os and @actions/exec by setting more entries (a model returning null falls back to the default). */
export function builtinModels(): ModelRegistry {
    const byPath = (table: Record<string, Transfer>, name: string): JsModel => ({
        call: (api) => {
            const t = table[[name, ...api.base.path].join(".")];
            if (!t) return null;
            api.transfer(t);
            return t.result ? { shape: { prim: t.result } } : {};
        },
    });
    const globals = new Map<string, JsModel>();
    for (const k of Object.keys(GLOBAL_FUNCTIONS)) {
        const g = k.split(".")[0];
        if (!globals.has(g)) globals.set(g, byPath(GLOBAL_FUNCTIONS, g));
    }
    const path = byPath(MODULE_FUNCTIONS, "path");
    return {
        globals,
        modules: new Map([
            ["path", path],
            ["node:path", path],
        ]),
    };
}
