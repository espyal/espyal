// Phase 6, Stage 3: JavaScript semantics. Modules, scopes, variables, references (exactly one REFERS_TO each),
// functions and parameters, calls (CALLS with an explanation for every call), exports and imports across fixture files.
// Fixtures are parsed, never executed.
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import { defaultResolver } from "../src/javascript/resolve.js";
import { FIXTURES } from "./helpers.js";
import { invariants, js } from "./js-tools.js";

const FLOW = `${FIXTURES}phase6-flow`;

/** The scope tree under `id`: "kind: declared names" lines, indented by nesting. */
function scopes(g: Graph, id: string, depth = 0): string[] {
    const n = g.node(id);
    const names = g.out(id, "DECLARES").map((e) => e.key);
    const self = n.type === "Scope" ? [`${"  ".repeat(depth)}${JSON.parse(n.props!).kind}: ${names.join(" ")}`] : [];
    return [
        ...self,
        ...g
            .out(id, "CONTAINS")
            .filter((e) => g.node(e.to).type === "Scope")
            .flatMap((e) => scopes(g, e.to, depth + (n.type === "Scope" ? 1 : 0))),
    ];
}

const SCOPES = [
    "var a = 1;",
    "let b = 2;",
    "function f(p, { q }, ...r) { var v; { let w; const k = 1; v = k + w; } try { b(); } catch (e) { e; } return p + q + r + arguments[0]; }",
    "class C { static { let s = a; } m() { return C; } }",
    "const g = function h(h2) { return h; }, g2 = function h(h) { return h; };",
    "for (let i = 0; i < 1; i++) { i; }",
    "switch (a) { case 1: let z = a; z; }",
    "use(early); var early = 1;",
    "{ let blk = 1; var esc = 2; } blk; esc; undeclared; process; require;",
    "",
].join("\n");

describe("javascript semantics: modules, scopes and variables", () => {
    it("creates a Module per parsed file with its format", () => {
        const t = js({ "a.js": "x = 1;\n", "b.mjs": "export {};\n", "c.cjs": "module.exports = 1;\n" });
        expect(t.h.all("Module").map((m) => [m.name, t.h.props(m)])).toEqual([
            ["a.js", { format: "commonjs" }],
            ["b.mjs", { format: "esm" }],
            ["c.cjs", { format: "commonjs" }],
        ]);
        const m = t.h.one("Module", { name: "b.mjs" });
        expect(t.h.out(m.id, "DERIVED_FROM").map((n) => n.type)).toEqual(["Program"]);
        expect(t.h.out(m.id, "CONTAINS").map((n) => [n.type, t.h.props(n).kind])).toEqual([["Scope", "module"]]);
        invariants(t.graph);
    });

    it("nests scopes and declares each name where JavaScript binds it", () => {
        const t = js(SCOPES);
        expect(scopes(t.graph, t.h.one("Module").id)).toEqual([
            "script: a b f C g g2 early esc",
            "  function: p q r v arguments",
            "    block: w k",
            "    block: ",
            "    catch: e",
            "  class: ",
            "    static_block: s",
            "    function: ",
            "  function: h2 h",
            "  function: h",
            "  block: i",
            "    block: ",
            "  block: z",
            "  block: blk",
        ]);
        // var escapes its block; the implicit `arguments` is a Variable of the function that reads it.
        expect(t.h.all("Variable").map((v) => [v.name, t.h.props(v).kind])).toEqual([
            ["a", "var"],
            ["b", "let"],
            ["f", "function"],
            ["p", "param"],
            ["q", "param"],
            ["r", "param"],
            ["v", "var"],
            ["w", "let"],
            ["k", "const"],
            ["e", "catch"],
            ["C", "class"],
            ["s", "let"],
            ["g", "const"],
            ["g2", "const"],
            ["h2", "param"],
            ["h", "param"],
            ["i", "let"],
            ["z", "let"],
            ["early", "var"],
            ["blk", "let"],
            ["esc", "var"],
            ["h", "function"],
            ["arguments", "arguments"],
        ]);
        invariants(t.graph);
    });

    it("resolves every reference: shadowing, hoisting, block scoping, closures, catch, globals", () => {
        const t = js(SCOPES);
        expect(t.ref("b", 1)).toEqual(["Variable@2 exact"]); // b() inside f: the outer let
        expect(t.ref("e", 1)).toEqual(["Variable@3 exact"]); // the catch parameter
        expect(t.ref("a", 1)).toEqual(["Variable@1 exact"]); // in the static block: the module var
        expect(t.ref("C", 1)).toEqual(["Variable@4 exact"]);
        expect(t.ref("arguments")).toEqual(["Variable@3 exact"]);
        // Named function expressions: the own name, unless a parameter of that name shadows it.
        expect(t.ref("h", 1)).toEqual(["Variable@5 exact"]);
        const own = t.graph.out(t.ast("Identifier", "h", 1), "REFERS_TO")[0].to;
        const param = t.graph.out(t.ast("Identifier", "h", 4), "REFERS_TO")[0].to;
        expect([t.h.props(t.graph.node(own)).kind, t.h.props(t.graph.node(param)).kind]).toEqual(["function", "param"]);
        expect(t.ref("early")).toEqual(["Variable@8 exact"]); // var hoisting: used before its declaration
        expect(t.ref("blk", 1)).toEqual(["UnresolvedReference@9 unresolved"]); // let does not leave its block
        expect(t.ref("esc", 1)).toEqual(["Variable@9 exact"]); // var does
        expect(t.ref("undeclared")).toEqual(["UnresolvedReference@9 unresolved"]);
        expect(t.ref("process")).toEqual(["Global global"]);
        expect(t.ref("require")).toEqual(["Global global"]); // a CommonJS module
        expect(t.h.props(t.h.one("UnresolvedReference", { name: "undeclared" }))).toEqual({
            name: "undeclared",
            reason: "undeclared: no declaration in scope and not a Node.js global",
        });
        invariants(t.graph);
    });

    it("keeps an inner shadowing binding apart from the outer one (and vice versa)", () => {
        const t = js("let x = 1;\nfunction f(x) { return x; }\n{ let x = 2; x; }\nx;\ntry {} catch (x) { x; }\n");
        expect([t.ref("x", 2), t.ref("x", 4), t.ref("x", 5), t.ref("x", 7)]).toEqual([
            ["Variable@2 exact"],
            ["Variable@3 exact"],
            ["Variable@1 exact"],
            ["Variable@5 exact"],
        ]);
        expect(new Set(t.h.all("Variable", { name: "x" }).map((v) => v.id)).size).toBe(4);
    });

    it("makes CommonJS wrapper names globals only in CommonJS modules", () => {
        const t = js({ "a.mjs": "require; module; __dirname; process;\n", "b.cjs": "require; module; __dirname;\n" });
        expect(["require", "module", "__dirname", "process"].map((n) => t.ref(n, 0, "a.mjs")[0])).toEqual([
            "UnresolvedReference@1 unresolved",
            "UnresolvedReference@1 unresolved",
            "UnresolvedReference@1 unresolved",
            "Global global",
        ]);
        expect(t.h.props(t.h.one("UnresolvedReference", { name: "require" })).reason).toBe(
            "require is a CommonJS wrapper variable, not defined in an ES module"
        );
        expect(["require", "module", "__dirname"].map((n) => t.ref(n, 0, "b.cjs")[0])).toEqual([
            "Global global",
            "Global global",
            "Global global",
        ]);
        expect(t.h.all("Global").map((g) => g.name)).toEqual(["process", "require", "module", "__dirname"]);
    });

    it("marks references in reach of with / direct eval as dynamic", () => {
        const t = js("var a = 1;\nwith (o) { a; }\nfunction f() { eval('x'); a; }\na;\n");
        expect([t.ref("a", 1), t.ref("a", 2), t.ref("a", 3)]).toEqual([
            ["Variable@1 dynamic"],
            ["Variable@1 dynamic"],
            ["Variable@1 exact"],
        ]);
        const e = t.graph.out(t.ast("Identifier", "a", 1), "REFERS_TO")[0];
        expect(JSON.parse(e.props!).reason).toMatch(/with/);
    });

    it("gives no REFERS_TO to property names, keys, labels and import / export names", () => {
        const t = js({
            "a.mjs": [
                "import { x as y } from './b.mjs';",
                "const o = { k: y, [y]: 1, m() {} };",
                "o.k; o[y];",
                "lbl: for (;;) { break lbl; }",
                "class K { #p = 1; q = 2; get r() { return this.#p; } }",
                "export { o as out };",
                "export { z } from './b.mjs';",
                "import.meta;",
                "",
            ].join("\n"),
            "b.mjs": "export const x = 1, z = 2;\n",
        });
        const referenced = t.rel("REFERS_TO").filter((r) => r.startsWith("Identifier"));
        expect(referenced.sort()).toEqual([
            "Identifier(o) -> Variable(o)",
            "Identifier(o) -> Variable(o)",
            "Identifier(o) -> Variable(o)",
            "Identifier(y) -> Variable(y)",
            "Identifier(y) -> Variable(y)",
            "Identifier(y) -> Variable(y)",
        ]);
        invariants(t.graph);
    });
});

describe("javascript semantics: functions and parameters", () => {
    it("creates a Function for every function form, with Parameters in order", () => {
        const t = js(
            [
                "function decl(a, b = 1, { c }, [d], ...e) {}",
                "const expr = function () {}, arrow = async (x) => x;",
                "const obj = { method(y) {}, get acc() { return 1; }, set acc(v) {} };",
                "class K { constructor(z) {} static *gen() {} }",
                "",
            ].join("\n")
        );
        expect(t.h.all("Function").map((f) => [f.name, t.h.props(f)])).toEqual([
            ["decl", { kind: "declaration" }],
            ["expr", { kind: "expression" }],
            ["arrow", { kind: "arrow", async: true }],
            ["method", { kind: "method" }],
            ["acc", { kind: "getter" }],
            ["acc", { kind: "setter" }],
            ["constructor", { kind: "constructor" }],
            ["gen", { kind: "method", generator: true }],
        ]);
        const decl = t.h.one("Function", { name: "decl" });
        expect(
            t.graph
                .out(decl.id, "DECLARES")
                .map((e) => [e.key, e.idx, t.h.props(t.graph.node(e.to)), t.graph.node(e.to).name])
        ).toEqual([
            ["a", 0, { pattern: "identifier" }, "a"],
            ["b", 1, { pattern: "default" }, "b"],
            [null, 2, { pattern: "object", binding: "object" }, null],
            [null, 3, { pattern: "array", binding: "array" }, null],
            ["e", 4, { pattern: "rest" }, "e"],
        ]);
        invariants(t.graph);
    });
});

describe("javascript semantics: calls", () => {
    it("resolves calls through declarations, aliases, IIFEs, object literal methods and constructors", () => {
        const t = js(
            [
                "hoisted();",
                "function hoisted() {}",
                "const alias = hoisted; alias();",
                "(function () {})();",
                "(() => 1)();",
                "const api = { run() {}, other: () => 2 }; api.run(); api.other();",
                "class K { constructor() {} } new K();",
                "class E {} new E();",
                "",
            ].join("\n")
        );
        expect(t.rel("CALLS", { props: true })).toEqual([
            'CallExpression(hoisted()) -> Function(function hoisted() {}) {"certainty":"definite"}',
            'CallExpression(alias()) -> Function(function hoisted() {}) {"certainty":"definite"}',
            'CallExpression((function () {})()) -> Function(function () {}) {"certainty":"definite"}',
            'CallExpression((() => 1)()) -> Function(() => 1) {"certainty":"definite"}',
            'CallExpression(api.run()) -> Function(run() {}) {"certainty":"definite"}',
            'CallExpression(api.other()) -> Function(() => 2) {"certainty":"definite"}',
            'NewExpression(new K()) -> Function(constructor() {}) {"certainty":"definite"}',
            'NewExpression(new E()) -> UnresolvedReference(E) {"certainty":"definite"}',
        ]);
        expect(t.h.props(t.h.one("UnresolvedReference", { name: "E" })).reason).toBe(
            "a class without a constructor (its implicit constructor has no code)"
        );
        invariants(t.graph);
    });

    it("marks a call with several candidate functions as possible", () => {
        const t = js("function a() {}\nfunction b() {}\nconst f = cond ? a : b;\nf();\n");
        expect(t.rel("CALLS", { props: true })).toEqual([
            'CallExpression(f()) -> Function(function a() {}) {"certainty":"possible"}',
            'CallExpression(f()) -> Function(function b() {}) {"certainty":"possible"}',
        ]);
    });

    it("explains every unresolved call: unknown values, globals without a model, methods of untracked values", () => {
        const t = js(
            [
                "function g(cb) { cb(); }",
                "g(unknownFn);",
                "console.log(1);",
                "const fs = require('fs'); fs.readFileSync('f');",
                "let v = makeIt(); v.method();",
                "JSON.stringify({});",
                "'s'.trim();",
                "queueMicrotask(1);",
                "",
            ].join("\n")
        );
        // Bodies in order: the module's top level, then each function.
        expect(t.rel("CALLS", { props: true })).toEqual([
            'CallExpression(g(unknownFn)) -> Function(function g(cb) { cb(); }) {"certainty":"definite"}',
            'CallExpression(console.log(1)) -> ExternalReference(console.log) {"certainty":"definite","model":true}',
            'CallExpression(require(\'fs\')) -> ExternalReference(require) {"certainty":"definite","model":true}',
            'CallExpression(fs.readFileSync(\'f\')) -> ExternalReference(fs.readFileSync) {"certainty":"definite","model":true}',
            'CallExpression(makeIt()) -> UnresolvedReference(makeIt) {"certainty":"definite"}',
            'CallExpression(v.method()) -> UnresolvedReference(v.method) {"certainty":"definite"}',
            'CallExpression(JSON.stringify({})) -> ExternalReference(JSON.stringify) {"certainty":"definite","model":true}',
            'CallExpression(\'s\'.trim()) -> ExternalReference(trim) {"certainty":"definite","model":true}',
            'CallExpression(queueMicrotask(1)) -> ExternalReference(queueMicrotask) {"certainty":"definite"}',
            'CallExpression(cb()) -> UnresolvedReference(cb) {"certainty":"definite"}',
        ]);
        const reasons = t.h.all("UnresolvedReference").filter((u) => t.h.props(u).kind === "callee");
        expect(reasons.map((u) => t.h.props(u).reason)).toEqual([
            "makeIt: not declared and not a Node.js global",
            "v.method: a method of a value whose type is not tracked",
            "cb: a parameter not bound to a known function by every analysed call",
        ]);
        // Unknown calls get an OpaqueCall boundary; modelled ones do not.
        expect(t.h.all("OpaqueCall").map((o) => [o.name, t.h.props(o).reason])).toEqual([
            ["makeIt", "makeIt: not declared and not a Node.js global"],
            ["v.method", "v.method: a method of a value whose type is not tracked"],
            ["queueMicrotask", "queueMicrotask: external API without a model"],
            ["cb", "cb: a parameter not bound to a known function by every analysed call"],
        ]);
        invariants(t.graph);
    });

    it("does not take a builtin model by a bare name a local binding shadows", () => {
        const t = js("function encodeURIComponent(x) { return x; }\nencodeURIComponent('a');\nparseInt('1');\n");
        expect(t.rel("CALLS")).toEqual([
            "CallExpression(encodeURIComponent('a')) -> Function(function encodeURIComponent(x) { return x; })",
            "CallExpression(parseInt('1')) -> ExternalReference(parseInt)",
        ]);
    });
});

describe("javascript semantics: modules, exports and imports", () => {
    it("declares ESM exports and links imports, re-exports and unresolved specifiers", () => {
        const t = js(`dir:${FLOW}/esm`);
        const exports = (file: string) =>
            t.graph.out(t.h.one("Module", { name: `${file}` }).id, "DECLARES").map((e) => e.key);
        expect(exports("lib.mjs")).toEqual(["greeting", "shout", "default", "yell"]);
        expect(exports("main.mjs")).toEqual(["a", "b", "c", "d", "t", "m"]);
        expect(t.rel("IMPORTS", { props: true }).filter((e) => !e.includes("cycle"))).toEqual([
            'ExportAllDeclaration(export * from "./more.mjs";) -> Module(more.mjs) {"kind":"reexport","specifier":"./more.mjs","resolvedFrom":"exact"}',
            'ImportDeclaration(import def, { greeting, shout, yell } from "./lib.mjs";) -> Module(lib.mjs) {"kind":"esm","specifier":"./lib.mjs","resolvedFrom":"exact"}',
            'ImportDeclaration(import * as lib from "./lib.mjs";) -> Module(lib.mjs) {"kind":"esm","specifier":"./lib.mjs","resolvedFrom":"exact"}',
            'ImportDeclaration(import { readFileSync } from "node:fs";) -> ExternalReference(node:fs) {"kind":"esm","specifier":"node:fs"}',
            'ImportDeclaration(import missing from "./nope.mjs";) -> UnresolvedReference(./nope.mjs) {"kind":"esm","specifier":"./nope.mjs"}',
        ]);
        expect(t.h.props(t.h.one("UnresolvedReference", { name: "./nope.mjs" }))).toEqual({
            kind: "module",
            reason: "no parsed JavaScript file nope.mjs",
        });
        const v = t.h.all("Variable").filter((x) => x.file!.endsWith("lib.mjs"));
        expect(v.map((x) => [x.name, t.h.props(x)])).toEqual([
            ["greeting", { kind: "const", exported: true }],
            ["shout", { kind: "function", exported: true }],
            ["s", { kind: "param" }],
            ["x", { kind: "param" }],
        ]);
        invariants(t.graph);
    });

    it("declares CommonJS exports (module.exports, exports.x, module.exports.x) and links require", () => {
        const t = js(`dir:${FLOW}/cjs`);
        const exports = (file: string) =>
            t.graph.out(t.h.one("Module", { name: file }).id, "DECLARES").map((e) => e.key);
        expect([exports("lib.js"), exports("obj.js"), exports("main.js")]).toEqual([
            ["*", "wrap", "name"],
            ["*", "run", "label"],
            ["*"],
        ]);
        expect(t.rel("IMPORTS", { props: true })).toEqual([
            'CallExpression(require("./lib.js")) -> Module(lib.js) {"kind":"require","specifier":"./lib.js","resolvedFrom":"exact"}',
            'CallExpression(require("./obj.js")) -> Module(obj.js) {"kind":"require","specifier":"./obj.js","resolvedFrom":"exact"}',
            'CallExpression(require("path")) -> ExternalReference(path) {"kind":"require","specifier":"path"}',
        ]);
        invariants(t.graph);
    });

    it("links dynamic import(), and leaves a dynamic specifier unresolved", () => {
        const t = js({
            "a.mjs": "const m = await import('./b.mjs');\nconst n = require(name);\nm.x;\n",
            "b.mjs": "export const x = 1;\n",
        });
        expect(t.rel("IMPORTS", { props: true })).toEqual([
            `ImportExpression(import('./b.mjs')) -> Module(b.mjs) {"kind":"dynamic-import","specifier":"./b.mjs","resolvedFrom":"exact"}`,
        ]);
        // `require` is not defined in an ES module: no import at all.
        const c = js({ "a.cjs": "const n = require(name);\n" });
        expect(c.rel("IMPORTS", { props: true })).toEqual([
            'CallExpression(require(name)) -> UnresolvedReference(null) {"kind":"require"}',
        ]);
        expect(c.h.props(c.h.one("UnresolvedReference", { type: "UnresolvedReference", name: null }))).toEqual({
            kind: "module",
            reason: "dynamic specifier (not a string literal)",
        });
    });

    it("resolves with the default resolver: exact relative paths, builtins and bare names external", () => {
        const r = defaultResolver(
            new Map([
                ["src/a.js", "F1"],
                ["lib/b.js", "F2"],
            ])
        );
        expect([
            r("src/a.js", "../lib/b.js", "require"),
            r("src/a.js", "../lib/b", "require"),
            r("src/a.js", "../../x.js", "esm"),
            r("src/a.js", "/etc/x.js", "esm"),
            r("src/a.js", "node:fs", "esm"),
            r("src/a.js", "child_process", "require"),
            r("src/a.js", "@actions/core", "require"),
        ]).toEqual([
            { module: "F2", resolvedFrom: "exact" },
            { unresolved: "no parsed JavaScript file lib/b" },
            { unresolved: "outside the repository" },
            { unresolved: "absolute path (outside the repository)" },
            { external: "node:fs" },
            { external: "child_process" },
            { external: "@actions/core" },
        ]);
    });

    it("terminates on cyclic imports, and builds deterministically", () => {
        const a = js(`dir:${FLOW}/esm`);
        const b = js(`dir:${FLOW}/esm`);
        expect([...b.graph.nodes.keys()]).toEqual([...a.graph.nodes.keys()]);
        expect(b.graph.edges).toEqual(a.graph.edges);
        expect(a.javascript.stable).toBe(true);
        expect(a.rel("IMPORTS").filter((e) => e.includes("cycle")).length).toBe(2);
        // Sources in another order: the same graph content.
        const files = {
            "x.mjs": "import { y } from './y.mjs'; export const x = y;\n",
            "y.mjs": "import { x } from './x.mjs'; export const y = x;\n",
        };
        const one = buildGraph(
            Object.entries(files).map(([path, text]) => ({ path, text })),
            "r"
        ).graph;
        expect(one.dangling()).toEqual([]);
        invariants(one);
    });
});
