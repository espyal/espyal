// Phase 6, Stage 4: JavaScript data flow. Exact expected paths (through the context-sensitive trace), hard negatives
// (paths that must not exist), certainty and ends, over inline sources and the two-module fixtures (never executed).
import { describe, expect, it } from "vitest";
import { Graph } from "../src/graph.js";
import { analyzeJavaScript } from "../src/javascript/dataflow.js";
import { ingestJavaScript } from "../src/javascript/frontend.js";
import { builtinModels } from "../src/javascript/models.js";
import { FIXTURES } from "./helpers.js";
import { invariants, js, tools } from "./js-tools.js";

const FLOW = `${FIXTURES}phase6-flow`;
type T = ReturnType<typeof js>;
/** The OpaqueCall of the call whose callee is `callee` (`i`-th). */
const opaque = (t: T, callee: string, i = 0) => {
    const o = t.h.all("OpaqueCall").filter((n) => n.name === callee)[i];
    if (!o) throw new Error(`no OpaqueCall ${callee}`);
    return o.id;
};
const lit = (t: T, code: string, i = 0) => t.ast("StringLiteral", code, i);
const decl = (t: T, code: string, i = 0) => t.ast("VariableDeclarator", code, i);

describe("javascript data flow: definitions and references", () => {
    it("flows a declaration into its reads, and a later unconditional assignment kills it", () => {
        const t = js('let x = "a";\nx = "b";\nuse(x);\n');
        expect(t.path(lit(t, '"a"'), opaque(t, "use"))).toBeNull();
        const p = t.path(lit(t, '"b"'), opaque(t, "use"))!;
        expect(t.kinds(p)).toEqual(["value/ASSIGN", "value/REACHES", "value/ARGUMENT"]);
        expect(t.steps(p)).toEqual([
            'StringLiteral("b")',
            'AssignmentExpression(x = "b")',
            "Identifier(x)",
            "OpaqueCall(use(x))",
        ]);
        expect(p.certainty).toBe("definite");
        expect(t.ends(lit(t, '"a"'))).toEqual(["unread-definition"]);
        expect(t.ends(lit(t, '"b"'))).toEqual(["unknown-call"]);
        // READS from the reading expression, WRITES from the declarator / assignment, to the Variable.
        expect(t.rel("READS")).toEqual([
            "CallExpression(use(x)) -> UnresolvedReference(use)",
            "CallExpression(use(x)) -> Variable(x)",
        ]);
        expect(t.rel("WRITES")).toEqual([
            'VariableDeclarator(x = "a") -> Variable(x)',
            'AssignmentExpression(x = "b") -> Variable(x)',
        ]);
        invariants(t.graph);
    });

    it("keeps both values of a conditional assignment as possible, and an unassigned path too", () => {
        const t = js('let x = "a";\nif (c) x = "b";\nuse(x);\nlet y;\nif (c) { y = "d"; } else {}\nuse2(y);\n');
        for (const v of ['"a"', '"b"']) expect(t.path(lit(t, v), opaque(t, "use"))!.certainty).toBe("possible");
        expect(t.origins(t.ast("Identifier", "x", 2))).toEqual([
            'constant StringLiteral("a")',
            'constant StringLiteral("b")',
        ]);
        expect(t.path(lit(t, '"d"'), opaque(t, "use2"))!.certainty).toBe("possible");
    });

    it("merges logical, conditional and switch branches", () => {
        const t = js(
            'let x = "a";\nc && (x = "b");\nlet y = c ? "t" : "f";\nlet z = "z0";\nswitch (c) { case 1: z = "z1"; break; case 2: z = "z2"; }\nuse(x, y, z);\n'
        );
        const o = opaque(t, "use");
        expect(["a", "b", "t", "f", "z0", "z1", "z2"].map((v) => t.path(lit(t, `"${v}"`), o)?.certainty)).toEqual(
            Array(7).fill("possible")
        );
        expect(t.kinds(t.path(lit(t, '"t"'), o))).toEqual([
            "select/OPERAND",
            "value/DECLARE",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
    });

    it("iterates loops to a fixed point: a value assigned later in the body reaches the next iteration", () => {
        const t = js('let x = "a";\nwhile (c) { use(x); x = "b"; }\nuse2(x);\nfor (const e of list) use3(e);\n');
        expect(t.path(lit(t, '"b"'), opaque(t, "use"))!.certainty).toBe("possible");
        expect(t.path(lit(t, '"a"'), opaque(t, "use2"))!.certainty).toBe("possible");
        expect(t.path(lit(t, '"b"'), opaque(t, "use2"))!.certainty).toBe("possible");
        // `list` is not declared: its UnresolvedReference stands for the value.
        const p = t.path(t.h.one("UnresolvedReference", { name: "list" }).id, opaque(t, "use3"))!;
        expect(t.kinds(p)).toEqual(["member/ELEMENT", "value/REACHES", "value/ARGUMENT"]);
    });

    it("hoists function declarations and var", () => {
        const t = js('use(f());\nfunction f() { return "h"; }\nuse2(v);\nvar v = "v";\n');
        expect(t.kinds(t.path(lit(t, '"h"'), opaque(t, "use")))).toEqual(["value/RETURNS/exit", "value/ARGUMENT"]);
        expect(t.path(lit(t, '"v"'), opaque(t, "use2"))).toBeNull(); // read before the assignment: undefined
        expect(t.origins(t.ast("Identifier", "v"))).toEqual(["undefined Identifier(v)"]);
    });

    it("keeps shadowing bindings apart: the inner value never reaches an outer read, nor the outer an inner one", () => {
        const t = js(
            'let v = "outer";\n{ let v = "inner"; use(v); }\nuse2(v);\nfunction f(v) { use3(v); }\nf("arg");\n'
        );
        expect(t.path(lit(t, '"inner"'), opaque(t, "use"))!.certainty).toBe("definite");
        expect(t.path(lit(t, '"outer"'), opaque(t, "use"))).toBeNull();
        expect(t.path(lit(t, '"outer"'), opaque(t, "use2"))!.certainty).toBe("definite");
        expect(t.path(lit(t, '"inner"'), opaque(t, "use2"))).toBeNull();
        expect(t.path(lit(t, '"outer"'), opaque(t, "use3"))).toBeNull();
        expect(t.path(lit(t, '"arg"'), opaque(t, "use3"))).not.toBeNull();
    });

    it("binds a thrown value to the catch parameter", () => {
        const t = js('try { throw "boom"; } catch (e) { use(e); }\n');
        expect(t.kinds(t.path(lit(t, '"boom"'), opaque(t, "use")))).toEqual([
            "value/THROW",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
    });
});

describe("javascript data flow: closures and module variables", () => {
    it("reads a module const in a function as definite, a reassigned module variable as possible", () => {
        const t = js(
            'const cfg = "c";\nfunction f() { use(cfg); }\nf();\nlet m = "a";\nfunction g() { use2(m); }\nm = "b";\ng();\n'
        );
        const p = t.path(lit(t, '"c"'), opaque(t, "use"))!;
        // Through the Variable (definitions -> Variable -> reads in other bodies).
        expect(t.kinds(p)).toEqual(["value/DECLARE", "value/REACHES", "value/REACHES/enter", "value/ARGUMENT"]);
        expect(p.certainty).toBe("definite");
        for (const v of ['"a"', '"b"']) expect(t.path(lit(t, v), opaque(t, "use2"))!.certainty).toBe("possible");
    });

    it("sees a nested function's assignment to an outer variable after its call (possible)", () => {
        const t = js('let x = "a";\nfunction set() { x = "b"; }\nset();\nuse(x);\n');
        const p = t.path(lit(t, '"b"'), opaque(t, "use"))!;
        expect(t.kinds(p)).toEqual(["value/ASSIGN", "value/REACHES/exit", "value/ARGUMENT"]);
        expect(p.certainty).toBe("possible");
        expect(t.path(lit(t, '"a"'), opaque(t, "use"))!.certainty).toBe("possible");
    });

    it("keeps closure values per invocation: the first call's argument does not reach the second call's result", () => {
        const t = js(
            'function outer(p) { const inner = () => p; return inner(); }\nconst r1 = outer("one");\nconst r2 = outer("two");\n'
        );
        const p = t.path(lit(t, '"one"'), decl(t, 'r1 = outer("one")'))!;
        expect(t.kinds(p)).toEqual([
            "value/ARGUMENT/enter",
            "value/REACHES",
            "value/REACHES/enter",
            "value/RETURNS/exit",
            "value/RETURNS/exit",
            "value/DECLARE",
        ]);
        expect(t.path(lit(t, '"one"'), decl(t, 'r2 = outer("two")'))).toBeNull();
        expect(t.path(lit(t, '"two"'), decl(t, 'r2 = outer("two")'))).not.toBeNull();
    });
});

describe("javascript data flow: expressions, objects and arrays", () => {
    it("transfers through templates, concatenation, comparisons and unary operators", () => {
        const t = js('const a = p;\nuse(`x${a}`, "p" + a, a === "q", !a, typeof a, -a, (0, a), await a);\n');
        const o = opaque(t, "use");
        const kind = (code: string) =>
            t.kinds(
                t.path(
                    t.ast(
                        "Identifier",
                        "a",
                        1 + ["tpl", "cat", "eq", "not", "typeof", "neg", "seq", "await"].indexOf(code)
                    ),
                    o
                )
            )![0];
        expect(["tpl", "cat", "eq", "not", "typeof", "neg", "seq", "await"].map(kind)).toEqual([
            "interpolate/TEMPLATE",
            "transform/OPERAND",
            "predicate/OPERAND",
            "predicate/OPERAND",
            "predicate/OPERAND",
            "transform/OPERAND",
            "value/OPERAND",
            "value/AWAIT",
        ]);
        // A condition's test is a control dependency only.
        const c = js('const t = c ? "x" : "y";\nuse(t);\n');
        expect(c.path(c.ast("Identifier", "c"), opaque(c, "use"))).toBeNull();
    });

    it("resolves static keys of a local object literal field-sensitively", () => {
        const t = js(
            'const o = { a: "va", b: "vb" };\nuse(o.b);\nuse2(o.a);\nuse3(o[k]);\no.a = "va2";\nuse4(o.a);\nuse5(o);\n'
        );
        expect(t.path(lit(t, '"va"'), opaque(t, "use"))).toBeNull(); // o.b does not receive o.a's value
        expect(t.kinds(t.path(lit(t, '"vb"'), opaque(t, "use")))).toEqual(["value/PROPERTY", "value/ARGUMENT"]);
        expect(t.path(lit(t, '"vb"'), opaque(t, "use2"))).toBeNull();
        // A computed key reads the whole object (a member of it).
        expect(t.kinds(t.path(lit(t, '"va"'), opaque(t, "use3")))).toEqual([
            "store/PROPERTY",
            "value/DECLARE",
            "value/REACHES",
            "member/PROPERTY",
            "value/ARGUMENT",
        ]);
        // A static property write replaces the field; the whole object holds both.
        expect(t.path(lit(t, '"va"'), opaque(t, "use4"))).toBeNull();
        expect(t.kinds(t.path(lit(t, '"va2"'), opaque(t, "use4")))).toEqual(["value/PROPERTY", "value/ARGUMENT"]);
        expect(t.kinds(t.path(lit(t, '"va2"'), opaque(t, "use5")))).toEqual([
            "store/PROPERTY",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
        expect(t.path(lit(t, '"va"'), opaque(t, "use5"))).not.toBeNull();
    });

    it("forgets an object's fields once code that is not tracked may change it", () => {
        const t = js('const o = { a: "va" };\nmutate(o);\nuse(o.a);\n');
        expect(t.kinds(t.path(lit(t, '"va"'), opaque(t, "use")))).toEqual([
            "store/PROPERTY",
            "value/DECLARE",
            "value/REACHES",
            "member/PROPERTY",
            "value/ARGUMENT",
        ]);
    });

    it("destructures objects and arrays with defaults and rest", () => {
        const t = js(
            'const { a, b: [c, d = "dflt"], ...rest } = { a: "va", b: ["vc"], z: "vz" };\nuse(a, c, d, rest);\nconst [x, , y] = arr;\nuse2(x, y);\n'
        );
        const o = opaque(t, "use");
        expect(t.kinds(t.path(lit(t, '"va"'), o))).toEqual(["value/PROPERTY", "value/REACHES", "value/ARGUMENT"]);
        expect(t.kinds(t.path(lit(t, '"vc"'), o))).toEqual(["value/ELEMENT", "value/REACHES", "value/ARGUMENT"]);
        expect(t.path(lit(t, '"dflt"'), o)!.certainty).toBe("possible");
        expect(t.path(lit(t, '"vz"'), t.ast("Identifier", "a", 1))).toBeNull(); // a is only the `a` field
        expect(t.kinds(t.path(lit(t, '"vz"'), o))).toEqual([
            "store/PROPERTY",
            "value/DECLARE",
            "member/PROPERTY",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
        expect(t.kinds(t.path(t.h.one("UnresolvedReference", { name: "arr" }).id, opaque(t, "use2")))).toEqual([
            "value/DECLARE",
            "member/ELEMENT",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
    });

    it("stores array elements and spreads, and reads static indexes", () => {
        const t = js(
            'const arr = ["e0", "e1"];\nuse(arr[1]);\nconst all = [...arr, "e2"];\nuse2(all);\nconst o2 = { ...src, k: "e3" };\nuse3(o2.k, o2.other);\n'
        );
        expect(t.path(lit(t, '"e0"'), opaque(t, "use"))).toBeNull();
        expect(t.kinds(t.path(lit(t, '"e1"'), opaque(t, "use")))).toEqual(["value/PROPERTY", "value/ARGUMENT"]);
        expect(t.kinds(t.path(lit(t, '"e0"'), opaque(t, "use2")))).toEqual([
            "store/ELEMENT",
            "value/DECLARE",
            "value/REACHES",
            "store/SPREAD",
            "value/DECLARE",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
        expect(t.kinds(t.path(lit(t, '"e3"'), opaque(t, "use3")))).toEqual(["value/PROPERTY", "value/ARGUMENT"]);
        expect(t.kinds(t.path(t.h.one("UnresolvedReference", { name: "src" }).id, opaque(t, "use3")))).toEqual([
            "store/SPREAD",
            "value/DECLARE",
            "value/REACHES",
            "member/PROPERTY",
            "value/ARGUMENT",
        ]);
    });

    it("stores pushed elements into the array variable", () => {
        const t = js('const args = ["a"];\nargs.push("b");\nrun(args);\n');
        expect(t.kinds(t.path(lit(t, '"b"'), opaque(t, "run")))).toEqual([
            "store/ARGUMENT",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
    });
});

describe("javascript data flow: calls", () => {
    it("binds arguments and returns per call site: one call's argument never reaches another call's result", () => {
        const t = js('function id(v) { return v; }\nconst r1 = id("s1");\nconst r2 = id("s2");\n');
        const p = t.path(lit(t, '"s1"'), decl(t, 'r1 = id("s1")'))!;
        expect(t.kinds(p)).toEqual(["value/ARGUMENT/enter", "value/REACHES", "value/RETURNS/exit", "value/DECLARE"]);
        expect(p.contextDependent).toBe(true);
        expect(t.path(lit(t, '"s1"'), decl(t, 'r2 = id("s2")'))).toBeNull();
        expect(t.path(lit(t, '"s2"'), decl(t, 'r1 = id("s1")'))).toBeNull();
        invariants(t.graph);
    });

    it("terminates on recursion", () => {
        const t = js('function f(n) { return n ? f(n - 1) : n; }\nconst r = f("s");\n');
        const res = t.f.trace({ from: [lit(t, '"s"')] });
        expect(res.incomplete.some((x) => x.reason.startsWith("recursive invocation"))).toBe(true);
        expect(t.path(lit(t, '"s"'), decl(t, 'r = f("s")'))).not.toBeNull();
    });

    it("passes values through async functions and await", () => {
        const t = js(
            'async function get(v) { return v; }\nasync function main() { const r = await get("s"); use(r); }\nmain();\n'
        );
        expect(t.kinds(t.path(lit(t, '"s"'), opaque(t, "use")))).toEqual([
            "value/ARGUMENT/enter",
            "value/REACHES",
            "value/RETURNS/exit",
            "value/AWAIT",
            "value/DECLARE",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
    });

    it("calls callbacks passed to resolved functions and to builtin array methods", () => {
        const t = js(
            'function apply(fn, v) { return fn(v); }\nconst r = apply((x) => x + "!", "s");\nconst m = ["e"].map((y) => y);\nuse(r, m);\n'
        );
        expect(t.rel("CALLS", { props: true }).filter((c) => !c.includes("OpaqueCall") && !c.includes("use("))).toEqual(
            [
                'CallExpression(apply((x) => x + "!", "s")) -> Function(function apply(fn, v) { return fn(v); }) {"certainty":"definite"}',
                'CallExpression(["e"].map((y) => y)) -> ExternalReference(map) {"certainty":"definite","model":true}',
                'CallExpression(["e"].map((y) => y)) -> Function((y) => y) {"certainty":"definite","callback":true}',
                'CallExpression(fn(v)) -> Function((x) => x + "!") {"certainty":"possible"}',
            ]
        );
        expect(t.kinds(t.path(lit(t, '"s"'), decl(t, 'r = apply((x) => x + "!", "s")')))).toEqual([
            "value/ARGUMENT/enter",
            "value/REACHES",
            "value/ARGUMENT/enter",
            "value/REACHES",
            "transform/OPERAND",
            "value/RETURNS/exit",
            "value/RETURNS/exit",
            "value/DECLARE",
        ]);
        expect(t.kinds(t.path(lit(t, '"e"'), decl(t, 'm = ["e"].map((y) => y)')))).toEqual([
            "store/ELEMENT",
            "member/ELEMENT/enter",
            "value/REACHES",
            "store/RETURNS/exit",
            "value/DECLARE",
        ]);
    });

    it("binds rest parameters and `arguments` as stores (possible)", () => {
        const t = js(
            'function f(...rest) { return rest[0]; }\nfunction g() { return arguments[0]; }\nuse(f("s1"), g("s2"));\n'
        );
        const p = t.path(lit(t, '"s1"'), opaque(t, "use"))!;
        expect(t.kinds(p)).toEqual([
            "store/ARGUMENT/enter",
            "value/REACHES",
            "member/PROPERTY",
            "value/RETURNS/exit",
            "value/ARGUMENT",
        ]);
        expect(p.certainty).toBe("possible");
        expect(t.kinds(t.path(lit(t, '"s2"'), opaque(t, "use")))).toEqual([
            "store/ARGUMENT/enter",
            "value/REACHES",
            "member/PROPERTY",
            "value/RETURNS/exit",
            "value/ARGUMENT",
        ]);
    });

    it("ends arguments of unknown calls at an OpaqueCall; the result has no inflow (never argument -> result)", () => {
        const t = js('const lib = require("some-lib");\nconst r = lib.transform("s");\nuse(r);\n');
        expect(t.ends(lit(t, '"s"'))).toEqual(["unknown-call"]);
        expect(t.path(lit(t, '"s"'), decl(t, 'r = lib.transform("s")'))).toBeNull();
        expect(t.path(lit(t, '"s"'), opaque(t, "use"))).toBeNull();
        expect(t.origins(decl(t, 'r = lib.transform("s")'))).toEqual([
            'unknown-call CallExpression(lib.transform("s"))',
        ]);
        expect(t.f.boundary(t.ast("CallExpression", 'lib.transform("s")'), "backward").detail).toBe(
            "result of some-lib.transform: external API without a model"
        );
        expect(t.f.boundary(opaque(t, "lib.transform"), "forward").detail).toBe(
            "argument of lib.transform: some-lib.transform: external API without a model"
        );
    });

    it("models builtins by global or receiver: transform kinds, no security judgement", () => {
        const t = js(
            'const a = input;\nconst path = require("node:path");\nuse(JSON.stringify(a), encodeURIComponent(a), a.toUpperCase(), path.join("d", a), [a, b].join(","), Promise.resolve(a));\n'
        );
        const o = opaque(t, "use");
        const k = (i: number) => t.kinds(t.path(t.ast("Identifier", "a", i), o));
        expect([1, 2, 3, 4, 5, 6].map(k)).toEqual([
            ["transform/ARGUMENT", "value/ARGUMENT"],
            ["transform/ARGUMENT", "value/ARGUMENT"],
            ["transform/RECEIVER", "value/ARGUMENT"],
            ["transform/ARGUMENT", "value/ARGUMENT"],
            ["store/ELEMENT", "transform/RECEIVER", "value/ARGUMENT"],
            ["value/ARGUMENT", "value/ARGUMENT"],
        ]);
    });
});

describe("javascript data flow: modules", () => {
    it("flows across CommonJS modules through require, exports.x and module.exports", () => {
        const t = js(`dir:${FLOW}/cjs`);
        // console.log writes to the process's stdout (Stage 5 model).
        const log = t.h.one("StandardStream", { name: "stdout" }).id;
        const env = t.ast("MemberExpression", "process.env.INPUT");
        const p = t.path(env, decl(t, "out = lib.wrap(input)"))!;
        expect(t.steps(p)).toEqual([
            "MemberExpression(process.env.INPUT)",
            "VariableDeclarator(input = process.env.INPUT)",
            "Identifier(input)",
            "Parameter(v)",
            "Identifier(v)",
            "BinaryExpression(PREFIX + v)",
            "CallExpression(lib.wrap(input))",
            "VariableDeclarator(out = lib.wrap(input))",
        ]);
        expect(t.kinds(t.path(decl(t, "out = lib.wrap(input)"), log))).toEqual(["value/REACHES", "interpolate/STDOUT"]);
        // The array returned by obj.js's run() for `out`, through run's site.
        expect(
            t.kinds(t.path(env, decl(t, "arr = run(out)")))!.filter((k) => k.includes("/enter") || k.includes("/exit"))
        ).toEqual(["value/ARGUMENT/enter", "value/RETURNS/exit", "value/ARGUMENT/enter", "value/RETURNS/exit"]);
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.site])).toEqual([
            ["enter", t.ast("CallExpression", "lib.wrap(input)")],
            ["exit", t.ast("CallExpression", "lib.wrap(input)")],
        ]);
        // module.exports = { label: … } and module.exports.name: through their Export nodes, field by field.
        expect(t.steps(t.path(lit(t, '"obj"'), log))).toEqual([
            'StringLiteral("obj")',
            'Export(label: "obj")',
            "Identifier(label)",
            "Identifier(label)",
            "StandardStream(stdout)",
        ]);
        expect(t.kinds(t.path(lit(t, '"lib"'), log))).toEqual(["value/EXPORT", "value/PROPERTY", "interpolate/STDOUT"]);
        // The whole module.exports flows into the require call.
        expect(t.kinds(t.path(lit(t, '"lib"'), t.ast("CallExpression", 'require("./lib.js")')))).toEqual([
            "value/EXPORT",
            "store/EXPORT",
            "value/IMPORT",
        ]);
        // process.env.X is the process's inherited environment entry (Stage 5 model).
        expect(t.origins(env)).toEqual(["caller EnvironmentEntry(INPUT)"]);
        invariants(t.graph);
    });

    it("flows across ES modules: named, default, re-exported, namespace imports, per call site", () => {
        const t = js(`dir:${FLOW}/esm`);
        const a = decl(t, "a = shout(greeting)");
        const d = decl(t, 'd = yell("x")');
        const p = t.path(lit(t, '"hello"'), a)!;
        expect(t.kinds(p)).toEqual([
            "value/DECLARE",
            "value/EXPORT",
            "value/IMPORT",
            "value/REACHES",
            "value/ARGUMENT/enter",
            "value/REACHES",
            "transform/RECEIVER",
            "value/RETURNS/exit",
            "value/DECLARE",
        ]);
        expect(t.path(lit(t, '"x"', 0, "main.mjs"), a)).toBeNull(); // shout called twice: no cross-site flow
        expect(t.path(lit(t, '"hello"'), d)).toBeNull();
        expect(t.kinds(t.path(lit(t, '"more"'), decl(t, "b = lib.extra")))).toEqual([
            "value/DECLARE",
            "value/EXPORT",
            "value/PROPERTY",
            "value/DECLARE",
        ]);
        expect(
            t.path(t.ast("MemberExpression", "process.argv[2]"), decl(t, "c = def(process.argv[2])"))
        ).not.toBeNull();
        // fs.readFileSync is a FileRead (Stage 5 model): its path flows in as a selector; the content's own origin is
        // the read file (I2).
        expect(t.origins(decl(t, "t = readFileSync(a)"))).toEqual([
            'constant StringLiteral("hello")',
            "file-content FileRead(readFileSync(a))",
        ]);
        expect(t.origins(decl(t, "m = missing"))).toEqual(["unresolved UnresolvedReference(./nope.mjs)"]);
        // Cyclic imports: values cross both ways, through module-level definitions.
        expect(t.kinds(t.path(lit(t, '"a"', 0, "cycle-a.mjs"), decl(t, 'b = a + "b"')))).toEqual([
            "value/DECLARE",
            "value/EXPORT",
            "value/IMPORT",
            "value/REACHES",
            "transform/OPERAND",
            "value/DECLARE",
        ]);
        expect(t.path(lit(t, '"b"', 0, "cycle-b.mjs"), decl(t, "c = useB()"))).not.toBeNull();
        invariants(t.graph);
    });
});

describe("javascript data flow: boundaries", () => {
    it("explains where values start", () => {
        const t = js("function f(p) { use(p, this); }\nuse2(missing, process.argv);\n");
        expect(t.origins(t.ast("Identifier", "p", 1))).toEqual(["caller Parameter(p)"]);
        expect(t.origins(t.ast("ThisExpression", "this"))).toEqual(["this ThisExpression(this)"]);
        expect(t.f.boundary(t.h.one("UnresolvedReference", { name: "missing" }).id, "backward")).toEqual({
            kind: "unresolved",
            detail: "missing: no declaration in scope and not a Node.js global",
        });
        expect(t.origins(t.ast("MemberExpression", "process.argv"))).toEqual(["caller ProcessArgument(argv)"]);
    });
});

describe("javascript data flow: model hooks (the Stage 5 interface)", () => {
    it("calls models for members and calls of the unshadowed global or an imported module, never by bare name", () => {
        const text = [
            'const fs = require("fs");',
            "const v = process.env.X;",
            "const c = fs.readFileSync(v);",
            "function local(process) { return process.env.X; }",
            "",
        ].join("\n");
        const g = new Graph();
        const repo = g.addNode({ id: "repo", layer: "repository", language: null, type: "Repository", file: null });
        const r = ingestJavaScript(g, { path: "a.js", text }, { repo, idx: 0, packages: new Map() });
        const models = builtinModels();
        const seen: string[] = [];
        models.globals.set("process", {
            member: (api) => {
                seen.push(`member ${api.base.name}.${api.base.path.join(".")}`);
                if (api.base.path.join(".") !== "env.X") return null;
                const entry = api.semantic("EnvironmentEntry", api.node, "X", {}, "X");
                api.flow(entry, api.node.id, { kind: "value", via: "ENV" });
                return {};
            },
        });
        models.modules.set("fs", {
            call: (api) => {
                seen.push(`call ${api.base.name}.${api.base.path.join(".")} (${api.args.length} argument)`);
                api.transfer({ args: { 0: "transform" } });
                return {};
            },
        });
        const a = analyzeJavaScript(g, [r], { models });
        // Once per pass (the passes repeat until summaries are stable; their effects are de-duplicated).
        expect(seen.length % 3).toBe(0);
        expect(seen.slice(0, 3)).toEqual([
            "member process.env",
            "member process.env.X",
            "call fs.readFileSync (1 argument)",
        ]);
        expect(a.models).toBe(models);
        const t = tools(g, [{ path: "a.js", text }]);
        expect(
            t.kinds(t.path(t.sem("EnvironmentEntry", "process.env.X").id, decl(t as T, "c = fs.readFileSync(v)")))
        ).toEqual(["value/ENV", "value/DECLARE", "value/REACHES", "transform/ARGUMENT", "value/DECLARE"]);
        expect(t.rel("CALLS", { props: true })).toContain(
            'CallExpression(fs.readFileSync(v)) -> ExternalReference(fs.readFileSync) {"certainty":"definite","model":true}'
        );
        // The parameter `process` shadows the global: no model, a member of the parameter's value.
        expect(t.h.all("EnvironmentEntry")).toHaveLength(1);
        expect(g.dangling()).toEqual([]);
    });
});
