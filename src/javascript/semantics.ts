// JavaScript semantics (Phase 6, Stage 3) over the Babel AST of each parsed file. Nothing is run. Per file:
//   - Module (DERIVED_FROM the Program; props.format esm | commonjs | github-script: code embedded in a YAML scalar,
//     Phase 7, whose wrapper parameters are Variables of its script scope, `props.wrapper`, GS2);
//   - Scope nodes (module/script, function, block, catch, class, static_block): `Module -[CONTAINS]-> root Scope`,
//     `Scope -[CONTAINS]-> child Scope`, `Scope -[DECLARES {key: name}]-> Variable`. `var` and parameters bind in the
//     nearest function (or module / static block) scope; let/const/class and function declarations in the scope they
//     appear in, a sloppy-mode block function also setting a `var` of its name in the enclosing function when its
//     declaration is evaluated (Annex B.3.3, `annexB`); `var e` inside `catch (e)` hoisted, its initializer assigning
//     the catch parameter (Annex B.3.4); parameter initializers of a function with non-simple parameters do not see
//     the body's declarations (ECMA-262 §10.2.11 step 28); a named function or class expression's own name in its own
//     scope, shadowed by parameters and `var`s of the same name.
//     Names are resolved after the walk, so hoisting needs no ordering; the temporal dead zone is not modelled, and a
//     `for (let …)` head is one scope (no per-iteration copies);
//   - Variable (DERIVED_FROM its first binding Identifier; props.kind, exported) and, lazily, the implicit `arguments`
//     of a non-arrow function (DERIVED_FROM the function);
//   - `REFERS_TO {resolution}` from every reference Identifier (not a binding, property key, label, import/export name
//     or meta property): the Variable (exact), a synthetic Global (a Node.js global; CommonJS wrapper variables only in
//     CommonJS modules), or an UnresolvedReference per module and name (unresolved). Inside a `with` body, or in a
//     function (or module) containing a direct `eval(…)`, the resolution is `dynamic` (target: the static candidate;
//     a global candidate keeps its models and IMPORTS, with `possible` certainty: I5);
//   - Function (each function, arrow, method, accessor and class constructor) with `Function -[DECLARES {key, idx}]->
//     Parameter`;
//   - Export nodes (`Module -[DECLARES {key: name}]-> Export`): ESM named / default exports and re-exports, and for
//     CommonJS modules `*` (module.exports, always present), `module.exports = {k: …}` keys, `exports.x` /
//     `module.exports.x` (dropped when a `module.exports =` reassignment replaces the object they write, possible when
//     conditional, in a function or under a conditional reassignment: cjsWeak, B4);
//   - IMPORTS from ImportDeclaration / `require("…")` / `import(…)` / `export … from` to the Module, an
//     ExternalReference, another repository File (JSON data, an unparsed file) or an UnresolvedReference, through a
//     Resolver (resolve.ts: buildGraph uses Node.js resolution over the snapshot, nodeResolver).
// Data flow (READS / WRITES / FLOWS_TO / CALLS) is dataflow.ts.
import { posix } from "node:path";
import type { Graph, Loc } from "../graph.js";
import { nodeId } from "../schema.js";
import { LANGUAGE, siteAt, type JsFileResult, type JsNode } from "./frontend.js";
import type { ImportKind, Resolver } from "./resolve.js";

export const FUNCTION_TYPES = new Set([
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ObjectMethod",
    "ClassMethod",
    "ClassPrivateMethod",
]);
export const CLASS_TYPES = new Set(["ClassDeclaration", "ClassExpression"]);
export const CLASS_FIELDS = new Set(["ClassProperty", "ClassPrivateProperty", "ClassAccessorProperty"]);
const PROPERTY_TYPES = new Set([
    "ObjectProperty",
    "ObjectMethod",
    ...CLASS_FIELDS,
    "ClassMethod",
    "ClassPrivateMethod",
]);

/** Globals of Node.js 22: the ECMAScript global object (ECMA-262 §19) and Node's own
 * (https://nodejs.org/docs/latest-v22.x/api/globals.html). Identities only: no values are known. */
export const NODE_GLOBALS = new Set(
    [
        "globalThis Infinity NaN undefined eval isFinite isNaN parseFloat parseInt decodeURI decodeURIComponent",
        "encodeURI encodeURIComponent escape unescape AggregateError Array ArrayBuffer Atomics BigInt BigInt64Array",
        "BigUint64Array Boolean DataView Date Error EvalError FinalizationRegistry Float32Array Float64Array Function",
        "Int8Array Int16Array Int32Array Iterator JSON Map Math Number Object Promise Proxy RangeError ReferenceError",
        "Reflect RegExp Set SharedArrayBuffer String Symbol SyntaxError TypeError Uint8Array Uint8ClampedArray",
        "Uint16Array Uint32Array URIError WeakMap WeakRef WeakSet AbortController AbortSignal Blob Buffer",
        "BroadcastChannel CompressionStream CustomEvent DecompressionStream DOMException Event EventTarget fetch File",
        "FormData Headers MessageChannel MessageEvent MessagePort navigator Navigator performance Performance process",
        "queueMicrotask ReadableStream Request Response setImmediate setInterval setTimeout clearImmediate",
        "clearInterval clearTimeout structuredClone TextDecoder TextEncoder TransformStream URL URLSearchParams",
        "WebAssembly WebSocket WritableStream atob btoa console crypto global",
    ].flatMap((l) => l.split(" "))
);
/** The CommonJS module wrapper's parameters (https://nodejs.org/docs/latest-v22.x/api/modules.html#the-module-wrapper):
 * globals of CommonJS modules only; in an ES module they are not defined. */
export const COMMONJS_GLOBALS = new Set(["require", "module", "exports", "__dirname", "__filename"]);

export type ScopeKind = "module" | "script" | "function" | "block" | "catch" | "class" | "static_block";
const VAR_SCOPES = new Set<ScopeKind>(["module", "script", "function", "static_block"]);
export type Scope = {
    id: string;
    kind: ScopeKind;
    ast: JsNode;
    parent: Scope | null;
    names: Map<string, Variable>;
    eval: boolean; // a direct eval(…) in this var scope can declare or change names at run time
};
export type VarKind =
    "var" | "let" | "const" | "using" | "param" | "function" | "class" | "import" | "catch" | "arguments";
export type Variable = {
    id: string;
    name: string;
    kind: VarKind;
    scope: Scope;
    decl: JsNode; // first binding Identifier (the function for `arguments`)
    body: JsNode; // the body that owns it: Program, function, static block
    exported: boolean;
    captured: boolean; // referenced from another body (a nested function, field initializer or static block)
    mutated: boolean; // the object of a property write or delete somewhere
};
export type Ref = {
    target: string;
    // interpolation: a `${{ }}` placeholder of embedded code (target: its Interpolation): source text, not a name
    resolution: "exact" | "global" | "unresolved" | "dynamic" | "interpolation";
    v: Variable | null;
    global: string | null; // the Global's name (also for a dynamic reference without a Variable)
};
export type Param = {
    id: string;
    ast: JsNode; // Identifier, AssignmentPattern, RestElement, ObjectPattern or ArrayPattern
    idx: number;
    target: JsNode; // the binding pattern (inside AssignmentPattern / RestElement)
    dflt: JsNode | null;
    rest: boolean;
    name: string | null;
};
export type Fn = {
    id: string;
    ast: JsNode;
    name: string | null;
    module: JsModule;
    params: Param[];
    returns: JsNode[]; // return arguments and a concise arrow body
    args: Variable | null; // the implicit `arguments`, when referenced
    async: boolean;
    generator: boolean;
};
export type ImportSite = {
    ast: JsNode;
    kind: ImportKind;
    specifier: string | null;
    target: string; // Module, ExternalReference or UnresolvedReference node
    module: JsModule | null;
    external: string | null;
};
export type Export = {
    id: string;
    name: string;
    module: JsModule;
    locals: Variable[]; // exported bindings: every definition flows in
    values: JsNode[]; // expressions written into it (export default, module.exports = …, exports.x = …)
    from: { site: ImportSite | null; name: string } | null; // re-export (`*`: the target's namespace); site set by linkModules
    named: boolean; // a CommonJS named export (exports.x): also a property of `*`
};
export type JsModule = {
    id: string;
    file: string;
    fileId: string;
    format: "esm" | "commonjs" | "github-script";
    result: JsFileResult;
    root: JsNode;
    kid: (n: JsNode, key: string) => JsNode | null;
    kids: (n: JsNode, key: string) => (JsNode | null)[];
    scopeAt: Map<string, Scope>; // AST id -> the scope it is evaluated in
    scopeOf: Map<string, Scope>; // AST id -> the scope it creates
    bodyOf: Map<string, JsNode>; // AST id -> the body it runs in
    refs: Map<string, Ref>;
    bindings: Map<string, Variable>; // binding Identifier -> its Variable (redeclarations too)
    variables: Variable[];
    functions: Map<string, Fn>; // by AST id
    ctors: Map<string, Fn>; // class AST id -> constructor
    exports: Map<string, Export>;
    stars: ImportSite[]; // export * from
    imports: Map<string, ImportSite>; // by AST id
    cjsWrites: Map<string, Export>; // `module.exports = …` / `exports.x = …` assignment AST id -> Export
    cjsProps: Map<string, Export>; // `module.exports = {k: v}`: value AST id -> Export k
    cjsWeak: Set<string>; // CommonJS export writes that may not reach importers (conditional, in a function, replaced)
    annexB: Map<string, Variable>; // sloppy block FunctionDeclaration AST id -> the var-scope Variable it also sets
    wrappers: Map<string, string>; // embedded code: wrapper parameter Variable id -> parameter name (GS2)
};

const str = (v: unknown) => (typeof v === "string" ? v : null);
export const locOf = (g: Graph, id: string): Loc => {
    const n = g.node(id);
    return {
        startOffset: n.startOffset,
        endOffset: n.endOffset,
        line: n.line,
        col: n.col,
        endLine: n.endLine,
        endCol: n.endCol,
    };
};

/** A static string of a literal (string, number, template without expressions), else null. */
export function staticString(m: JsModule, n: JsNode | null): string | null {
    if (!n) return null;
    // A `${{ }}` site's text is the expression's value, known only at run time (GS8): its placeholder is not text.
    if (m.result.embedded && siteAt(m.result.embedded.spans, n.start, n.end) >= 0) return null;
    if (n.type === "StringLiteral") return str(n.native.value);
    if (n.type === "NumericLiteral") return String(n.native.value);
    if (n.type === "TemplateLiteral" && !m.kids(n, "expressions").length)
        return str((m.kids(n, "quasis")[0]?.native.value as { cooked?: string } | undefined)?.cooked);
    return null;
}
/** The static key of a property / method (`a`, `"a"`, `1`, `["a"]`), else null (computed, private). */
export function propertyKey(m: JsModule, p: JsNode): string | null {
    const key = m.kid(p, "key");
    if (!key) return null;
    if (!p.native.computed && key.type === "Identifier") return nameOf(m, key);
    return staticString(m, key);
}
/** An identifier's name; null for a `${{ }}` placeholder (GS8: the name is the expression's value, known at run time). */
function nameOf(m: JsModule, n: JsNode): string | null {
    return m.result.embedded && siteAt(m.result.embedded.spans, n.start, n.end) >= 0 ? null : str(n.native.name);
}
/** The static property name of a member expression (`o.a`, `o["a"]`, `o[0]`), else null. */
export function memberKey(m: JsModule, n: JsNode): string | null {
    const p = m.kid(n, "property");
    if (!p) return null;
    if (!n.native.computed) return p.type === "Identifier" ? nameOf(m, p) : null;
    return staticString(m, p);
}
export const isMember = (n: JsNode | null) =>
    n !== null && (n.type === "MemberExpression" || n.type === "OptionalMemberExpression");

/** The binding Identifiers of a declaration pattern, in source order. */
export function patternIds(m: JsModule, n: JsNode | null, out: JsNode[] = []): JsNode[] {
    if (!n) return out;
    switch (n.type) {
        case "Identifier":
            out.push(n);
            break;
        case "ObjectPattern":
            for (const p of m.kids(n, "properties"))
                if (p) patternIds(m, p.type === "RestElement" ? m.kid(p, "argument") : m.kid(p, "value"), out);
            break;
        case "ArrayPattern":
            for (const e of m.kids(n, "elements")) patternIds(m, e, out);
            break;
        case "AssignmentPattern":
            patternIds(m, m.kid(n, "left"), out);
            break;
        case "RestElement":
            patternIds(m, m.kid(n, "argument"), out);
            break;
    }
    return out;
}

/** Children evaluated outside the scope their parent creates: computed keys and decorators of methods / fields, the
 * switch discriminant. */
const outerKey = (p: JsNode, key: string) =>
    ((PROPERTY_TYPES.has(p.type) || CLASS_TYPES.has(p.type)) && (key === "key" || key === "decorators")) ||
    (p.type === "SwitchStatement" && key === "discriminant");

function scopeKind(n: JsNode, format: JsModule["format"]): ScopeKind | null {
    const p = n.parent;
    if (!p) return format === "esm" ? "module" : "script";
    if (FUNCTION_TYPES.has(n.type)) return "function";
    if (CLASS_TYPES.has(n.type)) return "class";
    if (n.type === "StaticBlock") return "static_block";
    if (n.type === "CatchClause") return "catch";
    if (n.type === "SwitchStatement") return "block";
    if (n.type === "BlockStatement")
        return (FUNCTION_TYPES.has(p.type) || p.type === "CatchClause") && n.key === "body" ? null : "block";
    if (n.type === "ForStatement" || n.type === "ForInStatement" || n.type === "ForOfStatement") {
        const head = (n.native.init ?? n.native.left) as { type?: string; kind?: string } | null;
        return head?.type === "VariableDeclaration" && head.kind !== "var" ? "block" : null;
    }
    return null;
}

/** Is this Identifier a reference (read or assignment target), rather than a name of something? */
function isReference(n: JsNode): boolean {
    const p = n.parent;
    if (!p) return false;
    const k = n.key;
    if (isMember(p) && k === "property") return !!p.native.computed;
    if (PROPERTY_TYPES.has(p.type) && k === "key") return !!p.native.computed;
    if (k === "label" || k === "meta") return false;
    if (k === "id" && (FUNCTION_TYPES.has(p.type) || CLASS_TYPES.has(p.type))) return false;
    switch (p.type) {
        case "ImportSpecifier":
        case "ImportDefaultSpecifier":
        case "ImportNamespaceSpecifier":
        case "ExportNamespaceSpecifier":
        case "ExportDefaultSpecifier":
        case "MetaProperty":
        case "PrivateName":
        case "ImportAttribute":
            return false;
        case "ExportSpecifier":
            return k === "local" && !p.parent?.native.source;
    }
    return true;
}

/**
 * Scopes, variables, references, functions and exports of one parsed file. Adds the Module, Scope, Variable, Global,
 * UnresolvedReference, Function, Parameter and Export nodes and their DERIVED_FROM / CONTAINS / DECLARES / REFERS_TO
 * edges. Imports are linked afterwards (`linkModules`), when every module of the repository is known.
 */
export function moduleSemantics(g: Graph, r: JsFileResult): JsModule {
    const root = r.nodes[0];
    const byNative = new Map<unknown, JsNode>(r.nodes.map((n) => [n.native, n]));
    const kid = (n: JsNode, key: string) => byNative.get(n.native[key]) ?? null;
    const kids = (n: JsNode, key: string) => {
        const v = n.native[key];
        return Array.isArray(v) ? v.map((c) => byNative.get(c) ?? null) : [];
    };
    const format = r.embedded?.format ?? (root.native.sourceType === "module" ? "esm" : "commonjs");
    const m: JsModule = {
        id: nodeId("Module", LANGUAGE, root.id),
        file: r.file,
        fileId: r.fileId,
        format,
        result: r,
        root,
        kid,
        kids,
        scopeAt: new Map(),
        scopeOf: new Map(),
        bodyOf: new Map(),
        refs: new Map(),
        bindings: new Map(),
        variables: [],
        functions: new Map(),
        ctors: new Map(),
        exports: new Map(),
        stars: [],
        imports: new Map(),
        cjsWrites: new Map(),
        cjsProps: new Map(),
        cjsWeak: new Set(),
        annexB: new Map(),
        wrappers: new Map(),
    };
    const sem = (type: string, ast: JsNode, id: string, props: Record<string, unknown>, name?: string | null) => {
        g.addNode({
            id,
            layer: "semantic",
            language: LANGUAGE,
            type,
            file: r.file,
            loc: locOf(g, ast.id),
            name,
            props,
        });
        g.addEdge("DERIVED_FROM", id, ast.id);
        return id;
    };
    const e = r.embedded;
    sem("Module", root, m.id, e ? { format, embedded: true, ...e.props } : { format }, e?.path ?? r.file);

    // Scopes and bodies, in pre-order (parents first).
    const isBody = (n: JsNode) =>
        FUNCTION_TYPES.has(n.type) ||
        n.type === "StaticBlock" ||
        (n.key === "value" && CLASS_FIELDS.has(n.parent!.type));
    const withAt = new Map<string, JsNode | null>(); // the innermost `with` whose body holds the node
    for (const n of r.nodes) {
        const p = n.parent;
        let at: Scope;
        if (!p) {
            at = { id: nodeId("Scope", LANGUAGE, n.id), kind: scopeKind(n, format)!, ast: n, parent: null } as Scope;
            m.bodyOf.set(n.id, n);
            withAt.set(n.id, null);
        } else {
            const inner = m.scopeOf.get(p.id);
            at = inner && !outerKey(p, n.key) ? inner : m.scopeAt.get(p.id)!;
            const outerBody = outerKey(p, n.key) && FUNCTION_TYPES.has(p.type) ? p.parent! : p;
            m.bodyOf.set(n.id, isBody(n) ? n : m.bodyOf.get(outerBody.id)!);
            withAt.set(n.id, p.type === "WithStatement" && n.key === "body" ? p : withAt.get(p.id)!);
        }
        m.scopeAt.set(n.id, at);
        const kind = scopeKind(n, format);
        if (kind) {
            const s: Scope = {
                id: nodeId("Scope", LANGUAGE, n.id),
                kind,
                ast: n,
                parent: p ? at : null,
                names: new Map(),
                eval: false,
            };
            m.scopeOf.set(n.id, s);
            if (!p) m.scopeAt.set(n.id, s);
            sem("Scope", n, s.id, { kind });
            g.addEdge("CONTAINS", p ? at.id : m.id, s.id);
        }
    }
    const varScope = (s: Scope) => {
        while (!VAR_SCOPES.has(s.kind)) s = s.parent!;
        return s;
    };

    // Declarations. A name's Variable is its first declaration in the scope (`var x; var x`, a parameter redeclared by
    // `var`); a named function / class expression's own name only if nothing else in its scope declares the name.
    const interpolated = new Map<string, string>(); // Variable -> the Interpolation that is its name
    const declare = (scope: Scope, ident: JsNode, kind: VarKind) => {
        const name = ident.native.name as string;
        // A `${{ }}` placeholder in a binding position (GS8): the declared name is the expression's value, known only at
        // run time. Its own Variable, without a name and out of scope (no read resolves to the placeholder's text).
        const site = e ? siteAt(e.spans, ident.start, ident.end) : -1;
        let v = site < 0 ? scope.names.get(name) : undefined;
        if (!v) {
            v = {
                id: nodeId("Variable", LANGUAGE, ident.id),
                name,
                kind,
                scope,
                decl: ident,
                body: m.bodyOf.get(scope.ast.id)!,
                exported: false,
                captured: false,
                mutated: false,
            };
            if (site < 0) scope.names.set(name, v);
            else interpolated.set(v.id, e!.sites.get(site)!);
            m.variables.push(v);
        }
        m.bindings.set(ident.id, v);
    };
    const wrapperProps = new Map<string, Record<string, unknown>>();
    // Embedded code: the wrapper's parameters, declared first in the script scope (GS1, GS2: a `var` of the same name
    // redeclares the parameter; GS11's SyntaxError for a lexical redeclaration is not reported).
    for (const [i, p] of (e?.parameters ?? []).entries()) {
        const scope = m.scopeOf.get(root.id)!;
        const v: Variable = {
            id: nodeId("Variable", LANGUAGE, root.id, "wrapper", p.name),
            name: p.name,
            kind: "param",
            scope,
            decl: root,
            body: root,
            exported: false,
            captured: false,
            mutated: false,
        };
        scope.names.set(p.name, v);
        m.variables.push(v);
        m.wrappers.set(v.id, p.name);
        wrapperProps.set(v.id, { wrapper: true, idx: i, binding: p.binding, ...summaryOf(e!, ["GS2"]) });
    }
    const late: [Scope, JsNode, VarKind][] = [];
    const blockFns: [Scope, JsNode, JsNode][] = [];
    /** The simple catch parameter `name` of a catch clause between `at` and the var scope `vs`. */
    const catchParam = (at: Scope, vs: Scope, name: string) => {
        for (let x: Scope | null = at; x && x !== vs; x = x.parent)
            if (x.kind === "catch" && kid(x.ast, "param")?.type === "Identifier" && x.names.get(name)?.kind === "catch")
                return x.names.get(name)!;
        return null;
    };
    /** Strict mode code (ECMA-262 §11.2.2): module code, class bodies, and code under a "use strict" directive. */
    const strict = (n: JsNode) => {
        if (format === "esm") return true;
        for (let x = n.parent; x; x = x.parent) {
            if (CLASS_TYPES.has(x.type)) return true;
            const body = !x.parent ? x : FUNCTION_TYPES.has(x.type) ? kid(x, "body") : null;
            if (body && kids(body, "directives").some((d) => d && kid(d, "value")?.native.value === "use strict"))
                return true;
        }
        return false;
    };
    for (const n of r.nodes) {
        const at = m.scopeAt.get(n.id)!;
        const own = m.scopeOf.get(n.id);
        if (n.type === "VariableDeclaration") {
            const kind = n.native.kind as string;
            const vk: VarKind = kind === "var" ? "var" : kind === "let" ? "let" : kind === "const" ? "const" : "using";
            const s = kind === "var" ? varScope(at) : at;
            for (const d of kids(n, "declarations"))
                if (d)
                    for (const i of patternIds(m, kid(d, "id"))) {
                        declare(s, i, vk);
                        // Annex B.3.4: `var e` in `catch (e)` is hoisted, but its initializer assigns the catch
                        // parameter (the name resolves to it there).
                        const c = kind === "var" ? catchParam(at, s, i.native.name as string) : null;
                        if (c) m.bindings.set(i.id, c);
                    }
        } else if (FUNCTION_TYPES.has(n.type)) {
            const id = kid(n, "id");
            if (id && n.type === "FunctionDeclaration") declare(at, id, "function");
            if (id && n.type === "FunctionDeclaration" && !VAR_SCOPES.has(at.kind)) blockFns.push([at, n, id]);
            for (const p of kids(n, "params")) for (const i of patternIds(m, p)) declare(own!, i, "param");
            if (id && n.type === "FunctionExpression") late.push([own!, id, "function"]);
        } else if (CLASS_TYPES.has(n.type)) {
            const id = kid(n, "id");
            if (id && n.type === "ClassDeclaration") declare(at, id, "class");
            if (id && n.type === "ClassExpression") late.push([own!, id, "class"]);
        } else if (n.type === "CatchClause") {
            for (const i of patternIds(m, kid(n, "param"))) declare(own!, i, "catch");
        } else if (n.type === "ImportDeclaration") {
            for (const s of kids(n, "specifiers")) {
                const local = s && kid(s, "local");
                if (local) declare(m.scopeOf.get(root.id)!, local, "import");
            }
        } else if (n.type === "CallExpression") {
            const callee = kid(n, "callee");
            if (callee?.type === "Identifier" && callee.native.name === "eval") varScope(at).eval = true;
        }
    }
    for (const [s, ident, kind] of late)
        if (!s.names.has(ident.native.name as string)) declare(s, ident, kind);
        else m.bindings.set(ident.id, s.names.get(ident.native.name as string)!);
    // Annex B.3.3 (sloppy code): a function declared in a block also sets a `var` of its name in the enclosing function
    // when it is evaluated, unless that `var` would conflict with a lexical declaration or a parameter (B.3.3.1).
    for (const [block, fn, ident] of blockFns) {
        if (strict(fn) || interpolated.has(m.bindings.get(ident.id)!.id)) continue;
        const name = ident.native.name as string;
        const vs = varScope(block);
        let outer: Variable | null = null;
        let ok = true;
        for (let x = block.parent!; ok; x = x.parent!) {
            const d = x.names.get(name);
            if (d && x !== vs) ok = !["let", "const", "using", "class", "function"].includes(d.kind);
            if (d && x === vs) {
                ok = d.kind === "var" || d.kind === "function";
                outer = d;
            }
            if (x === vs) break;
        }
        if (!ok) continue;
        if (!outer) {
            outer = {
                id: nodeId("Variable", LANGUAGE, ident.id, "annexB"),
                name,
                kind: "var",
                scope: vs,
                decl: ident,
                body: m.bodyOf.get(vs.ast.id)!,
                exported: false,
                captured: false,
                mutated: false,
            };
            vs.names.set(name, outer);
            m.variables.push(outer);
        }
        m.annexB.set(fn.id, outer);
    }
    /** Whether `v`, found in function scope `s`, is invisible to reference `n` in a parameter initializer: with
     * non-simple parameters, the body's declarations have their own environment (ECMA-262 §10.2.11
     * FunctionDeclarationInstantiation step 28), which parameter expressions cannot see. */
    const hiddenFromParams = (v: Variable, s: Scope, n: JsNode) => {
        const f = s.ast;
        if (v.kind === "param" || v.kind === "arguments" || v.decl === kid(f, "id")) return false;
        if (kids(f, "params").every((p) => p?.type === "Identifier")) return false;
        for (let x = n; x.parent; x = x.parent) if (x.parent === f) return x.key === "params";
        return false;
    };

    // References, resolved after the walk (hoisting needs no ordering).
    const argumentsOf = (s: Scope): Variable => {
        const existing = s.names.get("arguments");
        if (existing) return existing;
        const v: Variable = {
            id: nodeId("Variable", LANGUAGE, s.ast.id, "arguments"),
            name: "arguments",
            kind: "arguments",
            scope: s,
            decl: s.ast,
            body: s.ast,
            exported: false,
            captured: false,
            mutated: false,
        };
        s.names.set("arguments", v);
        m.variables.push(v);
        return v;
    };
    const unresolved = new Map<string, string>();
    const pending: [JsNode, Ref][] = [];
    for (const n of r.nodes) {
        if (n.type !== "Identifier" || m.bindings.has(n.id) || !isReference(n)) continue;
        const name = n.native.name as string;
        // A placeholder parsed as a name refers to its Interpolation, never to a variable or global.
        const site = e ? siteAt(e.spans, n.start, n.end) : -1;
        if (site >= 0 && e!.sites.has(site)) {
            const ref: Ref = { target: e!.sites.get(site)!, resolution: "interpolation", v: null, global: null };
            m.refs.set(n.id, ref);
            pending.push([n, ref]);
            continue;
        }
        let v: Variable | null = null;
        let dynamic = false;
        for (let s: Scope | null = m.scopeAt.get(n.id)!; s; s = s.parent) {
            if (s.eval) dynamic = true;
            v = s.names.get(name) ?? null;
            if (v && s.kind === "function" && hiddenFromParams(v, s, n)) v = null;
            if (v) break;
            if (name === "arguments" && s.kind === "function" && s.ast.type !== "ArrowFunctionExpression") {
                v = argumentsOf(s);
                break;
            }
        }
        const w = withAt.get(n.id);
        // A `with` object may hold the name, unless the binding is declared inside the `with` body itself.
        if (w && !(v && v.scope.ast.start >= w.start && v.scope.ast.end <= w.end)) dynamic = true;
        let ref: Ref;
        if (v) {
            ref = { target: v.id, resolution: dynamic ? "dynamic" : "exact", v, global: null };
            if (m.bodyOf.get(n.id) !== v.body) v.captured = true;
        } else if (NODE_GLOBALS.has(name) || (COMMONJS_GLOBALS.has(name) && format === "commonjs")) {
            ref = { target: globalNode(g, name), resolution: dynamic ? "dynamic" : "global", v: null, global: name };
        } else {
            let id = unresolved.get(name);
            if (!id) {
                id = nodeId("UnresolvedReference", LANGUAGE, r.file, name);
                const reason = !COMMONJS_GLOBALS.has(name)
                    ? `${name}: no declaration in scope and not a Node.js global`
                    : format === "github-script"
                      ? `${name} is not in scope of a github-script script: a function body gets only the wrapper's parameters and the globals (GS13)`
                      : `${name} is a CommonJS wrapper variable, not defined in an ES module`;
                sem("UnresolvedReference", n, id, { name, reason }, name);
                g.node(id).layer = "reference";
                unresolved.set(name, id);
            }
            ref = { target: id, resolution: dynamic ? "dynamic" : "unresolved", v: null, global: null };
        }
        m.refs.set(n.id, ref);
        pending.push([n, ref]);
    }
    // Variables: identities before their edges (the implicit `arguments` were created during resolution).
    for (const v of m.variables) {
        const ip = interpolated.get(v.id);
        const props = {
            kind: v.kind,
            exported: undefined as true | undefined,
            ...wrapperProps.get(v.id),
            ...(ip ? { name: "dynamic", interpolation: ip } : {}),
        };
        sem("Variable", v.decl, v.id, props, ip ? null : v.name);
        g.addEdge("DECLARES", v.scope.id, v.id, { key: ip ? undefined : v.name });
    }
    for (const [n, ref] of pending)
        g.addEdge("REFERS_TO", n.id, ref.target, {
            props: { resolution: ref.resolution, ...(ref.resolution === "dynamic" ? { reason: dynamicReason } : {}) },
        });

    // Functions and parameters; return values; property writes (objects that are not only literal-shaped).
    for (const n of r.nodes) {
        if (FUNCTION_TYPES.has(n.type)) {
            const id = kid(n, "id");
            const decl = n.parent?.type === "VariableDeclarator" && n.key === "init" ? kid(n.parent, "id") : null;
            const isMethod = n.type === "ObjectMethod" || n.type === "ClassMethod" || n.type === "ClassPrivateMethod";
            const name =
                (id ? nameOf(m, id) : null) ??
                (isMethod ? propertyKey(m, n) : null) ??
                (decl?.type === "Identifier" ? nameOf(m, decl) : null);
            const methodKind = str(n.native.kind);
            const kind =
                n.type === "FunctionDeclaration"
                    ? "declaration"
                    : n.type === "FunctionExpression"
                      ? "expression"
                      : n.type === "ArrowFunctionExpression"
                        ? "arrow"
                        : methodKind === "get"
                          ? "getter"
                          : methodKind === "set"
                            ? "setter"
                            : methodKind === "constructor"
                              ? "constructor"
                              : "method";
            const f: Fn = {
                id: nodeId("Function", LANGUAGE, n.id),
                ast: n,
                name,
                module: m,
                params: [],
                returns: [],
                args:
                    m.scopeOf.get(n.id)!.names.get("arguments")?.kind === "arguments"
                        ? m.scopeOf.get(n.id)!.names.get("arguments")!
                        : null,
                async: !!n.native.async,
                generator: !!n.native.generator,
            };
            sem("Function", n, f.id, { kind, async: f.async || undefined, generator: f.generator || undefined }, name);
            kids(n, "params").forEach((p, idx) => {
                if (!p) return;
                const inner =
                    p.type === "AssignmentPattern"
                        ? kid(p, "left")!
                        : p.type === "RestElement"
                          ? kid(p, "argument")!
                          : p;
                const pname = inner.type === "Identifier" ? nameOf(m, inner) : null;
                const pattern =
                    {
                        Identifier: "identifier",
                        AssignmentPattern: "default",
                        RestElement: "rest",
                        ObjectPattern: "object",
                        ArrayPattern: "array",
                    }[p.type] ?? p.type;
                const param: Param = {
                    id: nodeId("Parameter", LANGUAGE, p.id),
                    ast: p,
                    idx,
                    target: inner,
                    dflt: p.type === "AssignmentPattern" ? kid(p, "right") : null,
                    rest: p.type === "RestElement",
                    name: pname,
                };
                sem(
                    "Parameter",
                    p,
                    param.id,
                    {
                        pattern,
                        binding:
                            inner.type === "Identifier"
                                ? undefined
                                : inner.type === "ObjectPattern"
                                  ? "object"
                                  : "array",
                    },
                    pname
                );
                g.addEdge("DECLARES", f.id, param.id, { key: pname ?? undefined, idx });
                f.params.push(param);
            });
            const body = kid(n, "body");
            if (body && body.type !== "BlockStatement") f.returns.push(body);
            m.functions.set(n.id, f);
            if (methodKind === "constructor") m.ctors.set(n.parent!.parent!.id, f);
        } else if (n.type === "ReturnStatement") {
            const arg = kid(n, "argument");
            const fn = m.functions.get(m.bodyOf.get(n.id)!.id);
            if (arg && fn) fn.returns.push(arg);
        } else if (
            (n.type === "AssignmentExpression" && isMember(kid(n, "left"))) ||
            (n.type === "UpdateExpression" && isMember(kid(n, "argument"))) ||
            (n.type === "UnaryExpression" && n.native.operator === "delete" && isMember(kid(n, "argument")))
        ) {
            const target = kid(n, n.type === "AssignmentExpression" ? "left" : "argument")!;
            const obj = kid(target, "object");
            const v = obj && m.refs.get(obj.id)?.v;
            if (v) v.mutated = true;
        }
    }

    exportsOf(g, m, sem);
    for (const v of m.variables) if (v.exported) g.node(v.id).props = JSON.stringify({ kind: v.kind, exported: true });
    return m;
}

const dynamicReason = "inside `with` or in reach of a direct eval(): the name may be bound at run time";

/** The synthetic Global of a Node.js global name (one per repository). */
export function globalNode(g: Graph, name: string): string {
    const id = nodeId("Global", LANGUAGE, name);
    if (!g.nodes.has(id))
        g.addNode({
            id,
            layer: "synthetic",
            language: LANGUAGE,
            type: "Global",
            file: null,
            name,
            props: { provider: "node" },
        });
    return id;
}

/** Export nodes of one module (ESM syntax; CommonJS assignments to module.exports / exports). */
function exportsOf(
    g: Graph,
    m: JsModule,
    sem: (type: string, ast: JsNode, id: string, props: Record<string, unknown>, name?: string | null) => string
) {
    const exp = (name: string, ast: JsNode): Export => {
        let e = m.exports.get(name);
        if (!e) {
            e = {
                id: nodeId("Export", LANGUAGE, m.file, name),
                name,
                module: m,
                locals: [],
                values: [],
                from: null,
                named: false,
            };
            sem("Export", ast, e.id, {}, name);
            g.addEdge("DECLARES", m.id, e.id, { key: name });
            m.exports.set(name, e);
        }
        return e;
    };
    const local = (e: Export, v: Variable | null | undefined) => {
        if (!v) return;
        v.exported = true;
        if (!e.locals.includes(v)) e.locals.push(v);
    };
    if (m.format === "commonjs") exp("*", m.root);
    // (A `dynamic` reference to the global, in reach of a direct eval, counts too: its writes are possible, cjsWeak.)
    const isGlobal = (n: JsNode | null, name: string) => n?.type === "Identifier" && m.refs.get(n.id)?.global === name;
    const moduleExports = (n: JsNode | null) =>
        isMember(n) && isGlobal(m.kid(n!, "object"), "module") && memberKey(m, n!) === "exports";
    // B4: which CommonJS export writes reach importers. A statement of the module's top level runs once, in order;
    // anything else (a branch, a function) may not run, or run after a reassignment. `module.exports = …` replaces the
    // object `exports` still names, so `exports.x` writes are lost when every reassignment is an unconditional
    // top-level statement not involving `exports` and `exports` is never rebound; `module.exports.x = …` is lost when
    // an unconditional top-level reassignment follows it. Other writes under a reassignment are possible.
    const top = (n: JsNode) => n.parent?.type === "ExpressionStatement" && n.parent.parent === m.root;
    const root = (n: JsNode): JsNode => (isMember(n) ? root(m.kid(n, "object")!) : n);
    const uses = (n: JsNode, name: string) =>
        m.result.nodes.some(
            (x) => x.start >= n.start && x.end <= n.end && x.type === "Identifier" && isGlobal(x, name)
        );
    const reassigned: { n: JsNode; sure: boolean; clean: boolean }[] = [];
    let rebound = false;
    if (m.format === "commonjs")
        for (const n of m.result.nodes) {
            if (n.type !== "AssignmentExpression") continue;
            const left = m.kid(n, "left")!;
            if (isGlobal(left, "exports")) rebound = true;
            if (n.native.operator !== "=" || !moduleExports(left)) continue;
            const sure = top(n) && !isDynamic(m, root(left));
            reassigned.push({ n, sure, clean: sure && !uses(m.kid(n, "right")!, "exports") });
        }
    for (const n of m.result.nodes) {
        if (n.type === "ExportNamedDeclaration") {
            const d = m.kid(n, "declaration");
            if (d?.type === "VariableDeclaration") {
                for (const decl of m.kids(d, "declarations"))
                    if (decl)
                        for (const i of patternIds(m, m.kid(decl, "id")))
                            local(exp(i.native.name as string, n), m.bindings.get(i.id));
            } else if (d) {
                const id = m.kid(d, "id");
                if (id) local(exp(id.native.name as string, n), m.bindings.get(id.id));
            }
            for (const s of m.kids(n, "specifiers")) {
                if (!s) continue;
                const exported = m.kid(s, "exported");
                const name = exported ? (str(exported.native.name) ?? str(exported.native.value)) : null;
                if (name === null) continue;
                const e = exp(name, s);
                if (m.kid(n, "source"))
                    e.from = {
                        site: null,
                        name:
                            s.type === "ExportNamespaceSpecifier"
                                ? "*"
                                : (str(m.kid(s, "local")?.native.name) ?? str(m.kid(s, "local")?.native.value) ?? name),
                    };
                else {
                    const l = m.kid(s, "local");
                    const ref = l && m.refs.get(l.id);
                    if (ref?.v) local(e, ref.v);
                }
            }
        } else if (n.type === "ExportDefaultDeclaration") {
            const d = m.kid(n, "declaration")!;
            const e = exp("default", n);
            e.values.push(d);
        } else if (n.type === "AssignmentExpression" && n.native.operator === "=" && m.format === "commonjs") {
            const left = m.kid(n, "left");
            const right = m.kid(n, "right")!;
            if (!isMember(left)) continue;
            if (moduleExports(left)) {
                const e = m.exports.get("*")!;
                e.values.push(right);
                m.cjsWrites.set(n.id, e);
                const weak = reassigned.length > 1 || !top(n) || isDynamic(m, root(left!));
                if (weak) m.cjsWeak.add(n.id);
                if (right.type === "ObjectExpression")
                    for (const p of m.kids(right, "properties")) {
                        const k = p && p.type !== "SpreadElement" ? propertyKey(m, p) : null;
                        if (k === null || k === "*" || (p!.type === "ObjectMethod" && p!.native.kind !== "method"))
                            continue;
                        const v = p!.type === "ObjectMethod" ? p! : m.kid(p!, "value")!;
                        const pe = exp(k, p!);
                        pe.values.push(v);
                        m.cjsProps.set(v.id, pe);
                        if (weak) m.cjsWeak.add(v.id);
                    }
                continue;
            }
            const obj = m.kid(left!, "object");
            const key = memberKey(m, left!);
            if (key !== null && key !== "*" && (isGlobal(obj, "exports") || moduleExports(obj))) {
                const viaExports = isGlobal(obj, "exports");
                const lost = viaExports
                    ? reassigned.length > 0 && reassigned.every((r) => r.clean) && !rebound
                    : top(n) && reassigned.some((r) => r.sure && r.n.start > n.start);
                if (lost) continue; // written on an object that is no longer module.exports when the module is loaded
                if (
                    !top(n) ||
                    isDynamic(m, root(left!)) ||
                    (reassigned.length && (viaExports || reassigned.some((r) => !r.sure)))
                )
                    m.cjsWeak.add(n.id);
                const e = exp(key, n);
                e.named = true;
                e.values.push(right);
                m.cjsWrites.set(n.id, e);
            }
        }
    }
}

/**
 * IMPORTS of every module: ImportDeclaration, `export … from`, `require("…")` (the unshadowed CommonJS global) and
 * `import(…)` → the target Module, an ExternalReference (`nodeId("ExternalReference", "javascript", "module",
 * specifier, "")`) or an UnresolvedReference (dynamic specifier, missing file, outside the repository). Props
 * `{kind, specifier, resolvedFrom?}`.
 */
export function linkModules(g: Graph, modules: JsModule[], resolve: Resolver) {
    const byFile = new Map(modules.map((m) => [m.fileId, m]));
    for (const m of modules) {
        const site = (ast: JsNode, kind: ImportKind, spec: JsNode | null) => {
            const specifier = staticString(m, spec);
            const r =
                specifier === null
                    ? {
                          unresolved:
                              spec && m.result.embedded && siteAt(m.result.embedded.spans, spec.start, spec.end) >= 0
                                  ? "the specifier holds a ${{ }} site: its text is known only at run time (GS8)"
                                  : "dynamic specifier (not a string literal)",
                      }
                    : m.format === "github-script" && kind === "require" && specifier === "@actions/github"
                      ? { unresolved: "@actions/github is ESM-only: require() of it fails in github-script v9 (GS11)" }
                      : m.format === "github-script" && kind === "dynamic-import" && /^\.{1,2}(\/|$)/.test(specifier)
                        ? // GS17 documents absolute paths only; a relative one resolves against the action's bundle
                          {
                              unresolved:
                                  "relative import() in a github-script script: only an absolute path is documented (GS17)",
                          }
                        : resolve(m.file, specifier, kind);
            let target: string;
            let mod: JsModule | null = null;
            let external: string | null = null;
            const props: Record<string, unknown> = { kind, specifier: specifier ?? undefined };
            if ("module" in r && byFile.has(r.module)) {
                mod = byFile.get(r.module)!;
                target = mod.id;
                props.resolvedFrom = r.resolvedFrom;
            } else if ("external" in r) {
                external = r.external;
                target = externalNode(g, "module", r.external, "");
                if (r.candidate) props.candidate = r.candidate;
            } else if ("file" in r) {
                // A repository file that is not code Espyal follows (JSON data …): the File is the imported value's
                // origin. Created like Phase 4's interpreter targets when no frontend made it.
                target = nodeId("File", r.file);
                if (!g.nodes.has(target)) {
                    const ext = posix.extname(r.file).slice(1);
                    g.addNode({
                        id: target,
                        layer: "repository",
                        language: ext === "json" ? "json" : null,
                        type: "File",
                        file: r.file,
                        name: r.file,
                        props: { notParsed: r.reason },
                    });
                    const repo = nodeId("Repository", "repository");
                    if (g.nodes.has(repo)) g.addEdge("CONTAINS", repo, target, { idx: g.out(repo, "CONTAINS").length });
                }
                Object.assign(props, { resolvedFrom: r.resolvedFrom, reason: r.reason });
            } else if ("module" in r && g.nodes.has(r.module)) {
                // A JavaScript file without AST (a fatal syntax error, too large): its File, with the reason.
                target = r.module;
                const fp = g.props(r.module);
                const why = (fp.parseError ? `syntax error: ${String(fp.parseError)}` : fp.notParsed) as
                    string | undefined;
                Object.assign(props, { resolvedFrom: r.resolvedFrom, reason: `not parsed (${why ?? "no AST"})` });
            } else {
                const reason = "unresolved" in r ? r.unresolved : `${r.module} is not a parsed JavaScript module`;
                target = nodeId("UnresolvedReference", LANGUAGE, ast.id, "import");
                g.addNode({
                    id: target,
                    layer: "reference",
                    language: LANGUAGE,
                    type: "UnresolvedReference",
                    file: m.file,
                    loc: locOf(g, ast.id),
                    name: specifier,
                    props: { kind: "module", reason },
                });
                g.addEdge("DERIVED_FROM", target, ast.id);
            }
            g.addEdge("IMPORTS", ast.id, target, { props });
            const s: ImportSite = { ast, kind, specifier, target, module: mod, external };
            m.imports.set(ast.id, s);
            return s;
        };
        for (const n of m.result.nodes) {
            if (n.type === "ImportDeclaration") site(n, "esm", m.kid(n, "source"));
            else if (n.type === "ImportExpression") site(n, "dynamic-import", m.kid(n, "source"));
            else if (n.type === "ExportAllDeclaration") m.stars.push(site(n, "reexport", m.kid(n, "source")));
            else if (n.type === "ExportNamedDeclaration" && m.kid(n, "source")) {
                const s = site(n, "reexport", m.kid(n, "source"));
                for (const sp of m.kids(n, "specifiers")) {
                    const ex = sp && m.kid(sp, "exported");
                    const name = ex ? (str(ex.native.name) ?? str(ex.native.value)) : null;
                    const e = name === null ? undefined : m.exports.get(name);
                    if (e?.from) e.from.site = s;
                }
            } else if (n.type === "CallExpression" && isRequire(m, n)) {
                site(n, "require", m.kids(n, "arguments")[0]);
                // A `require` a direct eval may shadow (I5): the import is possible.
                if (isDynamic(m, m.kid(n, "callee"))) {
                    const e = g.out(n.id, "IMPORTS")[0];
                    e.props = JSON.stringify({ ...JSON.parse(e.props!), certainty: "possible", reason: dynamicReason });
                }
            }
        }
    }
}

/** `require(x)` with the unshadowed CommonJS `require` (also when a direct eval may shadow it: `dynamic`, then the
 * import is possible, I5). */
export const isRequire = (m: JsModule, n: JsNode) => {
    const c = m.kid(n, "callee");
    const ref = c?.type === "Identifier" ? m.refs.get(c.id) : undefined;
    // In embedded github-script code, the wrapper's `require` parameter (GS3, GS15).
    return ref?.global === "require" || (!!ref?.v && m.wrappers.get(ref.v.id) === "require");
};

/** Provenance of what the github-script summary contributes (Phase 7 §2): source, model and rules. */
export const summaryOf = (e: { props: Record<string, unknown> }, rule: string[]) => ({
    source: "summary",
    model: e.props.model,
    rule,
});
/** A reference whose binding a direct eval may change at run time (its static candidate kept, I5). */
export const isDynamic = (m: JsModule, n: JsNode | null) => !!n && m.refs.get(n.id)?.resolution === "dynamic";

/** An ExternalReference: a module specifier (`member` "" for the module itself) or a global's member. One per
 * repository and name. */
export function externalNode(g: Graph, of: "module" | "global" | "method", name: string, member: string): string {
    const id = nodeId("ExternalReference", LANGUAGE, of, name, member);
    if (!g.nodes.has(id))
        g.addNode({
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
    return id;
}
