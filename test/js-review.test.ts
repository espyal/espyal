// Phase 6 review fixes (part A: data-flow core, robustness, performance). One describe per review finding id; each test
// pins the corrected path / relationship / certainty and, where the finding was a wrong fact, its hard negative.
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/generate.js";
import { invariants, js } from "./js-tools.js";

type T = ReturnType<typeof js>;
/** The OpaqueCall of the call whose callee is `callee` (`i`-th). */
const opaque = (t: T, callee: string, i = 0) => {
    const o = t.h.all("OpaqueCall").filter((n) => n.name === callee)[i];
    if (!o) throw new Error(`no OpaqueCall ${callee}`);
    return o.id;
};
const lit = (t: T, code: string, i = 0) => t.ast("StringLiteral", code, i);
const diags = (t: T, code: string) =>
    t.h.all("Diagnostic").filter((d) => d.name === code && d.language === "javascript");
/** CALLS from the call with source `code` as "Target(code) certainty". */
const calls = (t: T, code: string, type = "CallExpression") =>
    t
        .rel("CALLS", { from: t.ast(type, code), props: true })
        .map((s) => s.replace(/^.*? -> /, "").replace(/ \{"certainty":"(\w+)".*$/, " $1"));
const timed = (f: () => void) => {
    const t0 = performance.now();
    f();
    return performance.now() - t0;
};

describe("B13: deep nesting never crashes the build", () => {
    it("takes a 1000-link method chain conservatively, with a located JS_ANALYSIS_LIMIT warning", () => {
        const t = js(`const v = "src";\nconst s = v${".trim()".repeat(1000)};\nuse(s);\n`);
        const [d] = diags(t, "JS_ANALYSIS_LIMIT");
        expect(t.h.props(d)).toEqual({ severity: "warning" });
        expect(d.line).toBe(2); // at the expression cut short, not at the module
        expect(d.value).toMatch(/^expression nested deeper than 400 levels, not analysed in detail/);
        // The value read inside the part not analysed in detail still reaches the result (possible); the path is
        // longer than the default trace depth (the 600 outer links are analysed as usual).
        const p = t.f.trace({ from: [lit(t, '"src"')], to: [opaque(t, "use")], maxDepth: 2000 }).paths[0];
        expect(p.certainty).toBe("possible");
        expect(t.kinds(p)).toContain("transform/LIMIT");
        // Its calls are explained (unresolved, with the reason), so every call keeps a CALLS edge.
        expect(t.h.all("UnresolvedReference").filter((u) => /nested deeper/.test(String(u.props))).length).toBe(600);
        invariants(t.graph);
    });

    it("walks a 3000-term concatenation iteratively: no limit, the exact transform path", () => {
        const terms = Array.from({ length: 3000 }, (_, i) => `"p${i}"`).join(" + ");
        const t = js(`const v = "src";\nconst s = ${terms} + v;\nuse(s);\n`);
        expect(diags(t, "JS_ANALYSIS_LIMIT")).toEqual([]);
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(p.certainty).toBe("definite");
        expect(t.kinds(p)).toEqual([
            "value/DECLARE",
            "value/REACHES",
            "transform/OPERAND",
            "value/DECLARE",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
    });

    it("survives 5000-link member chains and 400 nested ternaries", () => {
        for (const text of [`const s = o${".a".repeat(5000)};\n`, `const s = ${"c ? 1 : ".repeat(450)}2;\n`]) {
            const r = buildGraph([{ path: "a.js", text }], "x");
            expect([...r.graph.nodes.values()].some((n) => n.name === "JS_ANALYSIS_LIMIT")).toBe(true);
        }
    });
});

describe("I8: valid code nested deeper than the parser supports", () => {
    it("is not parsed (JS_NOT_PARSED, info), not a syntax error", () => {
        const t = js(`const s = ${"[".repeat(1000)}1${"]".repeat(1000)};\n`);
        expect(diags(t, "JS_SYNTAX")).toEqual([]);
        const [d] = diags(t, "JS_NOT_PARSED");
        expect([d.value, t.h.props(d)]).toEqual([
            "JavaScript file not parsed: nesting deeper than the parser supports (its recursion exceeded the stack)",
            { severity: "info" },
        ]);
        const f = t.h.one("File", { name: "a.js" });
        expect(t.h.props(f).notParsed).toBe(
            "nesting deeper than the parser supports (its recursion exceeded the stack)"
        );
        expect(t.h.props(f).parseError).toBeUndefined();
    });
});

describe("P1: branch merges cost what changed, not the number of variables", () => {
    it("builds 2000 statements with a branch each (112 KB) in seconds", { timeout: 30000 }, () => {
        let s = "";
        for (let i = 0; i < 2000; i++)
            s += `let x${i} = ${i % 10 ? `x${i - 1} + 1` : "p"};\nif (x${i}) { use(x${i}); }\n`;
        expect(timed(() => buildGraph([{ path: "a.js", text: s }], "x"))).toBeLessThan(12000);
    });
});

describe("P2: a module variable shared by many functions", () => {
    it("flows through one Variable hub: edges linear in the functions, paths kept", { timeout: 30000 }, () => {
        let s = "let st = '';\n";
        for (let i = 0; i < 300; i++) s += `function g${i}(){ st = st + 'v${i}'; return st }\n`;
        for (let i = 0; i < 300; i++) s += `g${i}();\n`;
        const t = js(s);
        const flows = t.graph.edges.filter((e) => e.rel === "FLOWS_TO").length;
        expect(flows).toBeLessThan(12000); // 190,815 edges before (every definition into every read)
        // g0's definition still reaches g299's read, through the Variable (out of g0's call, into g299's).
        const p = t.path(t.ast("AssignmentExpression", "st = st + 'v0'"), t.ast("Identifier", "st", 599))!;
        expect(t.steps(p)).toEqual(["AssignmentExpression(st = st + 'v0')", "Variable(st)", "Identifier(st)"]);
        expect(t.kinds(p)).toEqual(["value/REACHES/exit", "value/REACHES/enter"]);
        expect(p.certainty).toBe("possible");
    });
});

describe("P3: nested loops cost linear in the nesting depth", () => {
    it("builds 16 nested loops in seconds", { timeout: 30000 }, () => {
        let open = "";
        let close = "";
        for (let i = 0; i < 16; i++) {
            open += `for (let i${i} = 0; i${i} < 3; i${i}++) { a = b; b = c; c = i${i};\n`;
            close += "}\n";
        }
        const text = `let a = 0, b = 0, c = 0;\n${open}use(a);\n${close}`;
        let t!: T;
        expect(timed(() => (t = js(text)))).toBeLessThan(5000); // ~60 s before (x1.9 per level)
        expect(diags(t, "JS_ANALYSIS_LIMIT")).toEqual([]);
        // The innermost loop's counter reaches `a` through the loop-carried definitions.
        expect(t.path(t.ast("UpdateExpression", "i15++"), opaque(t, "use"))).not.toBeNull();
    });
});

describe("B1: module state written by one function, read by a sibling", () => {
    it("reaches the read through the Variable, with matching call strings", () => {
        const t = js(
            'let cur;\nlet other;\nfunction set(v) { cur = v; }\nfunction setO(v) { other = v; }\nfunction get() { return cur; }\nset("src");\nsetO("o");\nuse(get());\n'
        );
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(t.steps(p)).toEqual([
            'StringLiteral("src")',
            "Parameter(v)",
            "Identifier(v)",
            "AssignmentExpression(cur = v)",
            "Variable(cur)",
            "Identifier(cur)",
            "CallExpression(get())",
            "OpaqueCall(use(get()))",
        ]);
        expect(t.kinds(p)).toEqual([
            "value/ARGUMENT/enter",
            "value/REACHES",
            "value/ASSIGN",
            "value/REACHES/exit",
            "value/REACHES/enter",
            "value/RETURNS/exit",
            "value/ARGUMENT",
        ]);
        expect(p.certainty).toBe("possible");
        expect(t.path(lit(t, '"o"'), opaque(t, "use"))).toBeNull(); // another variable's value
        invariants(t.graph);
    });
});

describe("B1: module state through intermediate calls", () => {
    it("drops the JavaScript call frames at the module variable (set/get called by other functions)", () => {
        const t = js(
            'let cur;\nfunction set(v) { cur = v; }\nfunction get() { return cur; }\nfunction init(x) { set(x); }\nfunction run() { return get(); }\ninit("src");\nuse(run());\n'
        );
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(t.steps(p)).toContain("Variable(cur)");
        expect(t.kinds(p).slice(-3)).toEqual(["value/RETURNS/exit", "value/RETURNS/exit", "value/ARGUMENT"]);
        expect(p.certainty).toBe("possible");
    });

    it("keeps the invoking command's frame: a script run by a workflow step", () => {
        const t = js({
            ".github/workflows/w.yml":
                'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node a.js "$X"\n        env:\n          X: ${{ github.event.issue.title }}\n',
            "a.js": "let cur;\nfunction set(v) { cur = v; }\nfunction init(x) { set(x); }\nfunction get() { return cur; }\nfunction run() { return get(); }\ninit(process.argv[2]);\nconsole.log(run());\n",
        });
        const env = t.h.one("EnvVar", { name: "X" }).id;
        const out = t.h.all("StandardStream").find((n) => n.language === "javascript" && n.name === "stdout")!.id;
        const p = t.path(env, out)!;
        expect(p.nodes.find((n) => n.type === "Variable")!.context.map((c) => t.g.node(c).type)).toEqual([
            "ShellCommand",
        ]);
        expect(p.nodes.at(-1)!.context.map((c) => t.g.node(c).type)).toEqual(["ShellCommand"]);
    });
});

describe("I1: a closure returned by a factory (environment shared across factory calls, documented)", () => {
    it("is possible, never definite, for every factory call's value", () => {
        const t = js(
            'function mk(v) { const w = v; return () => w; }\nconst fa = mk("src");\nconst fb = mk("lit");\nuse(fb());\n'
        );
        // Over-approximation: the first call's value is not separated from the second's (stated as possible).
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))!.certainty).toBe("possible");
        const p = t.path(lit(t, '"lit"'), opaque(t, "use"))!;
        expect(p.certainty).toBe("possible"); // definite before (a function's const read by its closure)
        expect(t.kinds(p)).toContain("value/REACHES/enter");
    });

    it("keeps a module const read in a function definite", () => {
        const t = js('const k = "c";\nfunction f() { return k; }\nuse(f());\n');
        expect(t.path(lit(t, '"c"'), opaque(t, "use"))!.certainty).toBe("definite");
    });
});

describe("B2: a function variable reassigned by a called closure", () => {
    it("calls both candidates (possible)", () => {
        const t = js(
            'function a() { return "ra"; }\nfunction b() { return "rb"; }\nlet f = a;\nfunction sw() { f = b; }\nsw();\nuse(f());\n'
        );
        expect(calls(t, "f()")).toEqual([
            'Function(function a() { return "ra"; }) possible',
            'Function(function b() { return "rb"; }) possible',
        ]);
        expect(t.path(lit(t, '"rb"'), opaque(t, "use"))!.certainty).toBe("possible");
    });

    it("keeps a call definite when no other body assigns the variable", () => {
        const t = js('function a() { return "ra"; }\nlet f = a;\nfunction rd() { return f; }\nrd();\nf();\n');
        expect(calls(t, "f()")).toEqual(['Function(function a() { return "ra"; }) definite']);
    });
});

describe("B3: object fields under aliasing, `this` stores and Object.assign", () => {
    it("a store through an alias reaches the original's reads (whole-object member, possible)", () => {
        const t = js(
            'const a = { k: "x" };\nconst b = a;\nb.k = "src";\nuse(a.k);\nconst q = { k: "y" };\nuse2(q.k);\n'
        );
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(p.certainty).toBe("possible");
        expect(t.steps(p)).toEqual([
            'StringLiteral("src")',
            'ObjectExpression({ k: "x" })',
            'VariableDeclarator(a = { k: "x" })',
            "Identifier(a)",
            "MemberExpression(a.k)",
            "OpaqueCall(use(a.k))",
        ]);
        // The old field value is no longer stated as a.k's value (only as a part of the object).
        expect(t.kinds(t.path(lit(t, '"x"'), opaque(t, "use")))).toEqual([
            "store/PROPERTY",
            "value/DECLARE",
            "value/REACHES",
            "member/PROPERTY",
            "value/ARGUMENT",
        ]);
        expect(t.path(lit(t, '"src"'), opaque(t, "use2"))).toBeNull(); // another object
    });

    it("a method's `this.k = v` reaches the receiver's later reads (out of the call)", () => {
        const t = js('const o = { k: "x", set(v) { this.k = v; } };\no.set("src");\nuse(o.k);\n');
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(p.certainty).toBe("possible");
        expect(t.kinds(p)).toEqual([
            "value/ARGUMENT/enter",
            "value/REACHES",
            "store/PROPERTY/exit",
            "value/DECLARE",
            "value/REACHES",
            "member/PROPERTY",
            "value/ARGUMENT",
        ]);
        // Not the field-sensitive `x` any more.
        expect(t.kinds(t.path(lit(t, '"x"'), opaque(t, "use")))).toContain("member/PROPERTY");
    });

    it("a constructor's `this.k = v` reaches the constructed object", () => {
        const t = js('class C { constructor(v) { this.k = v; } }\nconst c = new C("src");\nuse(c.k);\n');
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(t.steps(p)).toContain('NewExpression(new C("src"))');
        expect(p.certainty).toBe("possible");
    });

    it("Object.assign changes its target", () => {
        const t = js('const o = { k: "x" };\nObject.assign(o, { k: "src" });\nuse(o.k);\n');
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(t.kinds(p)).toEqual([
            "store/PROPERTY",
            "store/ARGUMENT",
            "value/REACHES",
            "member/PROPERTY",
            "value/ARGUMENT",
        ]);
    });

    it("a closure's field read does not keep fields of an object aliased in its own body", () => {
        const t = js('const o = { k: "x" };\nfunction f() { use(o.k); }\nconst p = o;\np.k = "src";\nf();\n');
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))!.certainty).toBe("possible");
        expect(t.kinds(t.path(lit(t, '"x"'), opaque(t, "use")))).toContain("member/PROPERTY");
    });

    it("for-of elements, chained assignments and `this` uses are aliases too", () => {
        const a = js('const arr = [{ k: "x" }];\nfor (const e of arr) e.k = "src";\nuse(arr[0].k);\n');
        expect(a.path(lit(a, '"src"'), opaque(a, "use"))!.certainty).toBe("possible");
        const b = js('let a, b;\na = b = { k: "x" };\nb.k = "src";\nuse(a.k);\n');
        expect(b.path(lit(b, '"src"'), opaque(b, "use"))!.certainty).toBe("possible");
        expect(b.kinds(b.path(lit(b, '"x"'), opaque(b, "use")))).toContain("member/PROPERTY");
        // `this` is not modelled beyond `this.k = v`: the receiver's fields are at least no longer stated.
        const c = js('const o = { k: "x", set(v) { Object.assign(this, { k: v }); } };\no.set("src");\nuse(o.k);\n');
        expect(c.kinds(c.path(lit(c, '"x"'), opaque(c, "use")))).toContain("member/PROPERTY");
        const d = js('const arr = [{ k: "x" }];\narr.forEach((e) => { e.k = "src"; });\nuse(arr[0].k);\n');
        expect(d.kinds(d.path(lit(d, '"x"'), opaque(d, "use")))).toContain("member/PROPERTY");
    });

    it("an object used as a whole in another function loses its fields everywhere", () => {
        const t = js('const o = { k: "x" };\nfunction f() { const p = o; p.k = "src"; }\nf();\nuse(o.k);\n');
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))!.certainty).toBe("possible");
        expect(t.kinds(t.path(lit(t, '"x"'), opaque(t, "use")))).toContain("member/PROPERTY");
    });
});

describe("B8: a builtin method's callback that is not a known function", () => {
    it("ends the receiver and arguments at an OpaqueCall (never only discarded)", () => {
        const t = js('const t = ["src"].map(decodeURIComponent);\nconst u = Promise.resolve("s2").then(handler);\n');
        const map = opaque(t, "(ArrayExpression).map");
        expect(t.h.props(t.g.node(map))).toEqual({
            callee: "(ArrayExpression).map",
            reason: "decodeURIComponent: a callback that is not a known function",
        });
        const p = t.path(lit(t, '"src"'), map)!;
        expect(t.kinds(p)).toEqual(["store/ELEMENT", "value/RECEIVER"]);
        expect(t.ends(lit(t, '"src"'))).toContain("unknown-call");
        expect(t.path(lit(t, '"s2"'), opaque(t, "Promise.resolve().then"))).not.toBeNull();
    });

    it("binds a known callback without a boundary", () => {
        const t = js('const t = ["src"].map((x) => x);\nuse(t);\n');
        expect(t.h.all("OpaqueCall").map((o) => o.name)).toEqual(["use"]);
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))).not.toBeNull();
    });
});

describe("B7: builtin method models chosen by name", () => {
    it("are a possible guess for a receiver of unknown type, with an OpaqueCall", () => {
        const t = js('class Foo { map(f) { return "own"; } }\nconst o = new Foo();\nuse(o.map((v) => v));\n');
        expect(calls(t, "o.map((v) => v)")).toEqual(["ExternalReference(map) possible", "Function((v) => v) possible"]);
        expect(t.h.props(t.g.node(opaque(t, "o.map"))).reason).toBe(
            "o.map: a method of a value whose type is not tracked (taken as the builtin map, possibly)"
        );
        expect(t.path(t.ast("Identifier", "o", 1), opaque(t, "o.map"))).not.toBeNull();
    });

    it("stay definite for a receiver known to be a string or an array", () => {
        const t = js('const s = "a b";\nuse(s.trim().split(" ").join("-"));\nuse2(`${s}`.toUpperCase());\n');
        expect(calls(t, 's.trim().split(" ").join("-")')).toEqual(["ExternalReference(join) definite"]);
        expect(calls(t, "s.trim()")).toEqual(["ExternalReference(trim) definite"]);
        expect(t.h.all("OpaqueCall").map((o) => o.name)).toEqual(["use", "use2"]);
        expect(t.path(lit(t, '"a b"'), opaque(t, "use"))!.certainty).toBe("definite");
    });
});

describe("B14: definitions in the middle of a try block", () => {
    it("may reach the handler", () => {
        const t = js('let x = "a";\ntry { x = "src"; f(); x = "b"; } catch (e) { use(x); }\n');
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(t.kinds(p)).toEqual(["value/ASSIGN", "value/REACHES", "value/ARGUMENT"]);
        expect(p.certainty).toBe("possible");
        for (const v of ['"a"', '"b"']) expect(t.path(lit(t, v), opaque(t, "use"))!.certainty).toBe("possible");
    });

    it("may reach the finalizer when the block throws", () => {
        const t = js('let x = "a";\ntry { x = "src"; f(); x = "b"; } finally { use(x); }\n');
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))!.certainty).toBe("possible");
    });
});

describe("B15: writes to process.env", () => {
    it("reach later reads of the entry; the inherited value becomes possible", () => {
        const t = js('process.env.X = "src";\nuse(process.env.X);\nuse2(process.env.Y);\n');
        const x = t.h.one("EnvironmentEntry", { name: "X" }).id;
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(t.steps(p)).toEqual([
            'StringLiteral("src")',
            "EnvironmentEntry(X)",
            "MemberExpression(process.env.X)",
            "OpaqueCall(use(process.env.X))",
        ]);
        expect(t.path(x, opaque(t, "use"))!.certainty).toBe("possible");
        // Y is not written: its inherited value stays definite.
        expect(t.path(t.h.one("EnvironmentEntry", { name: "Y" }).id, opaque(t, "use2"))!.certainty).toBe("definite");
    });

    it("also through destructuring of process.env", () => {
        const t = js('process.env.X = "src";\nconst { X } = process.env;\nuse(X);\n');
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))!.certainty).toBe("possible");
    });

    it("with a computed name, makes every inherited entry possible", () => {
        const t = js('process.env[k] = "src";\nuse(process.env.Y);\n');
        expect(t.path(t.h.one("EnvironmentEntry", { name: "Y" }).id, opaque(t, "use"))!.certainty).toBe("possible");
        expect(t.path(lit(t, '"src"'), t.h.one("EnvironmentEntry", { name: "@" }).id)).not.toBeNull();
    });
});

describe("B17: generators", () => {
    it("yielded values are the elements of the call's iterator", () => {
        const t = js('function* gen() { yield "src"; }\nfor (const v of gen()) use(v);\n');
        const p = t.path(lit(t, '"src"'), opaque(t, "use"))!;
        expect(t.kinds(p)).toEqual(["store/YIELD/exit", "member/ELEMENT", "value/REACHES", "value/ARGUMENT"]);
        expect(p.certainty).toBe("possible");
        expect(t.origins(t.ast("Identifier", "v", 1))).toEqual(['constant StringLiteral("src")']);
    });

    it("a yield expression's own value comes from the consumer", () => {
        const t = js("function* g() { const got = yield 1; use(got); }\ng().next(2);\n");
        expect(t.origins(t.ast("Identifier", "got", 1))).toEqual(["generator-input YieldExpression(yield 1)"]);
    });
});

// ---- Part B: semantics, resolution, invocation and boundaries ----

/** A workflow with one step `s` (its `run:` lines, or `uses:` with `with:` lines) and a later reference of output `v`. */
const wf = (step: string) =>
    `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - id: s\n${step}      - run: echo "\${{ steps.s.outputs.v }}"\n`;
const run = (...lines: string[]) => `        run: |\n${lines.map((l) => `          ${l}\n`).join("")}`;
const action = (inputs: string, main = "dist/index.js") =>
    `name: a\ndescription: d\ninputs:\n${inputs}runs:\n  using: node20\n  main: ${main}\n`;
/** IMPORTS from the call / declaration with source `code`: "Target(name) {props}". */
const imports = (t: T, code: string, type = "CallExpression", file?: string) =>
    t.g.out(t.ast(type, code, 0, file), "IMPORTS").map((e) => `${t.label(e.to)} ${e.props}`);
const stdout = (t: T, file = "a.js") =>
    t.h.all("StandardStream").find((n) => n.language === "javascript" && n.name === "stdout" && n.file === file)!.id;
const outputEnd = (t: T) => t.f.boundary(t.h.one("CallOutput", { name: "v" }).id, "backward");

describe("B16: action inputs read by a computed name", () => {
    const bundled = js({
        ".github/workflows/w.yml": wf(
            "        uses: ./act\n        with:\n          token: ${{ github.event.issue.title }}\n          extra: x\n"
        ),
        "act/action.yml": action("  token: {description: t}\n  other: {description: o}\n"),
        // The inlined toolkit of an ncc bundle (J9): the variable name is computed.
        "act/dist/index.js":
            "function getInput(name) { const val = process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] || ''; return val.trim(); }\nconsole.log(getInput('token'));\n",
    });
    const input = (name: string) => bundled.h.one("Input", { name }).id;
    const anyEnv = bundled.h.one("EnvironmentEntry", { name: "@" }).id;

    it("flow possibly into the read by computed name, never ending `unused`", () => {
        const p = bundled.path(input("token"), stdout(bundled, "act/dist/index.js"));
        expect(p?.certainty).toBe("possible"); // no path before (the input ended `unused`)
        expect(p!.nodes.slice(0, 2).map((n) => `${n.type}(${n.name})`)).toEqual([
            "Input(token)",
            "EnvironmentEntry(@)",
        ]);
        expect(p!.edges[0]).toMatchObject({ via: "INPUT", certainty: "possible" });
        for (const name of ["token", "other"]) expect(bundled.ends(input(name))).not.toContain("unused");
        // An undeclared `with:` key too, entered from the calling step.
        const extra = bundled.h.one("Argument", { name: "extra" }).id;
        const e = bundled.g.edges.find((x) => x.rel === "FLOWS_TO" && x.from === extra && x.to === anyEnv)!;
        expect(JSON.parse(e.props!)).toMatchObject({ via: "INPUT", certainty: "possible", call: "enter" });
        invariants(bundled.graph);
    });

    it("keeps the environment itself an origin of the computed read (not only the inputs bound into it)", () => {
        expect(bundled.origins(anyEnv)).toContain("dynamic EnvironmentEntry(@)");
    });

    it("ends an unread input at the unanalysed code the program runs (an external import, a child process)", () => {
        const t = js({
            ".github/workflows/w.yml": wf("        uses: ./act\n"),
            "act/action.yml": action("  v: {description: v}\n", "index.js"),
            "act/index.js": "require('some-helper').run();\nrequire('child_process').execSync('make');\n",
        });
        expect(t.f.boundary(t.h.one("Input", { name: "v" }).id, "forward")).toEqual({
            kind: "unanalysed-reader",
            detail: "input v of a node20 action: its analysed modules read no INPUT_ variable of this name, but code the program runs that is not analysed may (child processes of act/index.js, some-helper)",
        });
    });

    it("keeps `unused` for an input no code of the program can read (precision guard)", () => {
        const t = js({
            ".github/workflows/w.yml": wf("        uses: ./act\n"),
            "act/action.yml": action("  v: {description: v}\n", "index.js"),
            "act/index.js": "const core = require('@actions/core');\nconsole.log(core.getInput('w'), require('fs'));\n",
        });
        expect(t.f.boundary(t.h.one("Input", { name: "v" }).id, "forward").kind).toBe("unused");
    });
});

describe("B12: a literal GITHUB_OUTPUT record and other writers in its step", () => {
    const record = 'echo "v=1" >> "$GITHUB_OUTPUT"';

    it("ends `possible-writer` naming an unanalysed command of a Bash-only step", () => {
        const t = js({ ".github/workflows/w.yml": wf(run(record, "python3 gen.py", "make all")) });
        expect(outputEnd(t)).toEqual({
            kind: "possible-writer",
            detail: "output v: written as literal text by the analysed program, but the step also runs code that may write it (GITHUB_OUTPUT): make (.github/workflows/w.yml:10), python3 (.github/workflows/w.yml:9)",
        });
    });

    it("names a JavaScript write to a computed path, a child process and a helper script's command", () => {
        const t = js({
            ".github/workflows/w.yml": wf(run(record, "node dyn.js", "./helper.sh")),
            "dyn.js":
                "const fs = require('fs');\nlet q = process.env.GITHUB_OUTPUT;\nif (Math.random()) q = q + '';\nfs.appendFileSync(q, 'v=2');\nrequire('./lib');\n",
            "lib.js": "require('child_process').execSync('ls');\n",
            "helper.sh": "#!/bin/bash\nnpx some-tool\n",
        });
        expect(outputEnd(t).kind).toBe("possible-writer");
        // Phase 7 Stage 5: an unknown call (Math has no model) is an unknown effect too (actions/effects.ts).
        expect(outputEnd(t).detail).toMatch(
            /: Math\.random \(unknown call\) \(dyn\.js:3\), child process of child_process\.execSync \(lib\.js:1\), fs\.appendFileSync to a computed path \(dyn\.js:4\), some-tool \(helper\.sh:2\)$/
        );
    });

    it("names a record of unknown name written by the step", () => {
        const t = js({
            ".github/workflows/w.yml": wf(run(record, "node p.js")),
            "p.js": "require('fs').appendFileSync(process.env.GITHUB_OUTPUT, 'w<<EOF\\n' + process.env.SRC + '\\nEOF\\n');\n",
        });
        expect(outputEnd(t).detail).toMatch(/GITHUB_OUTPUT\): a record whose name is not static$/);
    });

    it("stays `constant` when the step runs only analysed code (precision guard)", () => {
        const t = js({
            ".github/workflows/w.yml": wf(run(record, "node ok.js", 'echo "done"')),
            "ok.js": "require('fs').writeFileSync('out.txt', 'x');\n",
        });
        expect(outputEnd(t).kind).toBe("constant");
    });
});

describe("I2: the content of a JavaScript file read", () => {
    it("comes from the file (file-content), the path literal only selecting it", () => {
        const t = js("const fs = require('fs');\nconst d = fs.readFileSync('data.txt', 'utf8');\nuse(d);\n");
        const read = t.sem("FileRead", "fs.readFileSync('data.txt', 'utf8')").id;
        expect(t.origins(t.ast("Identifier", "d", 1))).toEqual([
            "constant StringLiteral('data.txt')",
            "file-content FileRead(fs.readFileSync('data.txt', 'utf8'))",
        ]);
        expect(t.f.boundary(read, "backward")).toEqual({
            kind: "file-content",
            detail: "content read by fs.readFileSync from file data.txt",
        });
    });

    it("also for a computed path", () => {
        const t = js("const d = require('fs').readFileSync(process.env.P, 'utf8');\nuse(d);\n");
        expect(t.origins(t.ast("Identifier", "d", 1))).toEqual([
            "caller EnvironmentEntry(P)",
            "file-content FileRead(require('fs').readFileSync(process.env.P, 'utf8'))",
        ]);
    });

    it("in a runner context, ends at the runner's file version instead (precision guard)", () => {
        const t = js({
            ".github/workflows/w.yml": wf(run("node r.js")),
            "r.js": "const d = require('fs').readFileSync('data.txt', 'utf8');\nconsole.log(d);\n",
        });
        expect(t.f.trace({ to: [t.ast("Identifier", "d", 1)] }).paths.map((p) => p.end.kind)).toEqual([
            "initial-file",
            "constant",
        ]);
    });
});

describe("B4: CommonJS exports and the order of module.exports reassignments", () => {
    const use = (m: string, member: string) => ({
        "m.js": m,
        "u.js": `const m = require('./m');\nuse(m.${member});\n`,
    });
    const src = (t: T, i = 0) => t.ast("StringLiteral", '"src"', i, "m.js");
    const member = (t: T, code: string) => t.ast("MemberExpression", code, 0, "u.js");

    it("drops `exports.x` once module.exports is replaced (before or after it)", () => {
        for (const m of [
            'module.exports = { a: 1 };\nexports.b = "src";\n',
            'exports.b = "src";\nmodule.exports = { a: 1 };\n',
        ]) {
            const t = js(use(m, "b"));
            expect(t.path(src(t), member(t, "m.b"))).toBeNull();
            expect(t.h.all("Export", { file: "m.js" }).map((e) => e.name)).toEqual(["*", "a"]);
            expect(t.ends(src(t))).toEqual(["unread-definition"]);
        }
    });

    it("drops `module.exports.x` written before a replacement, keeps it after one", () => {
        const t = js(use('module.exports.x = "src";\nmodule.exports = { y: 1 };\n', "x"));
        expect(t.path(src(t), member(t, "m.x"))).toBeNull();
        const k = js(use('module.exports = {};\nmodule.exports.x = "src";\n', "x"));
        expect(k.path(src(k), member(k, "m.x"))!.certainty).toBe("definite");
    });

    it("makes conditional, in-function and rebinding-dependent exports possible", () => {
        const t = js({
            "m.js": 'if (c) exports.x = "src";\nfunction never() { exports.y = "src"; }\n',
            "u.js": "const m = require('./m');\nuse(m.x, m.y);\n",
        });
        expect(t.path(src(t, 0), member(t, "m.x"))!.certainty).toBe("possible");
        expect(t.path(src(t, 1), member(t, "m.y"))!.certainty).toBe("possible");
        const r = js(use('exports = module.exports = function () {};\nexports.b = "src";\n', "b"));
        expect(r.path(src(r), member(r, "m.b"))!.certainty).toBe("possible");
    });

    it("keeps a plain top-level `exports.x` definite (precision guard)", () => {
        const t = js(use('exports.x = "src";\n', "x"));
        expect(t.path(src(t), member(t, "m.x"))!.certainty).toBe("definite");
    });
});

describe("B19: a CommonJS require cycle", () => {
    it("gives the partial exports object: flows across the cycle are possible, its fields not known", () => {
        const t = js({
            "a.js": 'const b = require("./b");\nexports.v = "src";\nuse(b.w);\n',
            "b.js": 'const a = require("./a");\nexports.w = a.v;\n',
        });
        const p = t.path(t.ast("StringLiteral", '"src"', 0, "a.js"), opaque(t, "use"))!;
        expect(p.certainty).toBe("possible");
        expect(t.kinds(p)).toContain("value/IMPORT");
        expect(p.edges.filter((e) => e.via === "IMPORT").map((e) => e.certainty)).toEqual(["possible", "possible"]);
    });

    it("does not call the function a module in the cycle later assigns to module.exports", () => {
        const t = js({
            "a.js": 'const b = require("./b");\nmodule.exports = function fa() { return "src"; };\nb();\n',
            "b.js": 'const a = require("./a");\nmodule.exports = function fb() { return a(); };\n',
        });
        // At run time b.js may get a's first, empty exports object (a.js not finished): `a()` is not stated as fa.
        expect(calls(t, "a()")).toEqual(["UnresolvedReference(a) definite"]);
        expect(t.h.props(t.g.node(t.g.out(t.ast("CallExpression", "a()"), "CALLS")[0].to)).reason).toBe(
            "a: its value is not a statically known function"
        );
    });

    it("keeps a require outside any cycle definite (precision guard)", () => {
        const t = js({ "a.js": 'const b = require("./b");\nuse(b.w);\n', "b.js": 'exports.w = "src";\n' });
        expect(t.path(t.ast("StringLiteral", '"src"', 0, "b.js"), opaque(t, "use"))!.certainty).toBe("definite");
    });
});

describe("B5: parameter scope and Annex B.3.4 catch variables", () => {
    it("a parameter default cannot see the body's var of the same name", () => {
        const t = js('var b = "outer";\nfunction f(a = b) { var b = "src"; return a; }\nuse(f());\n');
        expect(t.ref("b", 1)).toEqual(["Variable@1 exact"]); // the default's b (body var at line 2)
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))).toBeNull();
        expect(t.path(lit(t, '"outer"'), opaque(t, "use"))).not.toBeNull();
        // A simple parameter list shares one environment with the body: unchanged.
        const s = js("function g(a) { var a; return a; }\nuse(g(1));\n");
        expect(s.ref("a", 2)).toEqual(["Variable@1 exact"]);
    });

    it("`var e` in `catch (e)` assigns the catch parameter; the hoisted var stays undefined", () => {
        const t = js(
            'function g() {\n  try { f(); } catch (e) {\n    var e = "src";\n    use(e);\n  }\n  return e;\n}\nuse2(g());\n'
        );
        expect(t.path(lit(t, '"src"'), opaque(t, "use"))?.certainty).toBe("definite");
        expect(t.path(lit(t, '"src"'), opaque(t, "use2"))).toBeNull();
        expect(t.origins(t.ast("Identifier", "e", 3))).toEqual(["undefined Identifier(e)"]);
    });
});

describe("B6: sloppy-mode block functions (Annex B.3.3)", () => {
    const inner = 'Function(function f() { return "inner"; })';
    const outer = 'Function(function f() { return "outer"; })';
    const code = (block: string, prefix = "") =>
        `${prefix}function f() { return "outer"; }\n${block}{ function f() { return "inner"; } }\nuse(f());\n`;

    it("calls the block function after its block ran (CommonJS script)", () => {
        expect(calls(js(code("")), "f()")).toEqual([`${inner} definite`]);
    });

    it("calls either when the block may not run", () => {
        expect(calls(js(code("if (c) ")), "f()")).toEqual([`${inner} possible`, `${outer} possible`]);
    });

    it("leaves strict code, and calls before the block, to the outer function (precision guards)", () => {
        expect(calls(js(code("", '"use strict";\n')), "f()")).toEqual([`${outer} definite`]);
        expect(calls(js({ "a.mjs": code("") }), "f()")).toEqual([`${outer} definite`]);
        const before = js('function f() { return "outer"; }\nuse(f());\n{ function f() { return "inner"; } }\n');
        expect(calls(before, "f()")).toEqual([`${outer} definite`]);
    });
});

describe("B10/B11: bare specifiers", () => {
    const pkg = '{"name":"lodash","main":"x.js"}';

    it("bind a same-named repository package nowhere: external, the directory a candidate only", () => {
        const t = js(
            {
                "a.js": "require('lodash');\n",
                "test/fixtures/lodash/package.json": pkg,
                "test/fixtures/lodash/x.js": "",
            },
            { "test/fixtures/lodash/package.json": pkg }
        );
        expect(imports(t, "require('lodash')")).toEqual([
            'ExternalReference(lodash) {"kind":"require","specifier":"lodash","candidate":["test/fixtures/lodash"]}',
        ]);
    });

    it("B10: an ES module import of a repository package's subpath is external too (no extension probing)", () => {
        const p = '{"name":"pkg"}';
        const t = js(
            { "a.mjs": "import x from 'pkg/lib/x';\n", "pkg/package.json": p, "pkg/lib/x.js": "" },
            { "pkg/package.json": p }
        );
        expect(imports(t, "import x from 'pkg/lib/x';", "ImportDeclaration")).toEqual([
            'ExternalReference(pkg/lib/x) {"kind":"esm","specifier":"pkg/lib/x","candidate":["pkg"]}',
        ]);
    });

    it("resolve a self-reference through exports, per condition (precision guard)", () => {
        const p = JSON.stringify({
            name: "self",
            exports: { ".": { node: { require: "./cjs.js", import: "./esm.mjs" } }, "./lib/*": "./lib/*.js" },
        });
        const t = js(
            {
                "a.js": "require('self');\nrequire('self/lib/u');\nrequire('self/missing');\n",
                "b.mjs": "import 'self';\n",
                "package.json": p,
                "cjs.js": "",
                "esm.mjs": "",
                "lib/u.js": "",
            },
            { "package.json": p }
        );
        const to = (code: string, type = "CallExpression") => imports(t, code, type).map((s) => s.split(" ")[0]);
        expect(to("require('self')")).toEqual(["Module(cjs.js)"]);
        expect(to("require('self/lib/u')")).toEqual(["Module(lib/u.js)"]);
        expect(to("import 'self';", "ImportDeclaration")).toEqual(["Module(esm.mjs)"]);
        expect(
            t.h.props(t.g.node(t.g.out(t.ast("CallExpression", "require('self/missing')"), "IMPORTS")[0].to))
        ).toEqual({ kind: "module", reason: "self: ./missing is not exported (package.json exports)" });
    });
});

describe("B18: string paths are files, numbers are file descriptors", () => {
    it('reads and writes files named "0" / "1"', () => {
        const t = js('const fs = require("fs");\nconst a = fs.readFileSync("0", "utf8");\nfs.writeFileSync("1", a);\n');
        expect(t.h.all("FileRead").map((n) => n.name)).toEqual(["0"]);
        expect(t.h.all("FileWrite").map((n) => n.name)).toEqual(["1"]);
        expect(t.h.all("StandardStream").filter((n) => n.language === "javascript")).toEqual([]);
    });

    it("keeps fd 0 / 1 and /dev/stdin as the standard streams (precision guard)", () => {
        const t = js(
            'const fs = require("fs");\nfs.writeFileSync(1, fs.readFileSync(0, "utf8"));\nfs.readFileSync("/dev/stdin");\n'
        );
        expect(t.h.all("FileRead")).toEqual([]);
        expect(
            t.h
                .all("StandardStream")
                .map((n) => n.name)
                .sort()
        ).toEqual(["stdin", "stdout"]);
    });
});

describe("I4/I6: node's command line", () => {
    const t = js({
        ".github/workflows/w.yml": wf(
            run(
                'node --require ./pre.js f.js "$A" "$B"',
                'node -r ./pre.js --conditions=x -C y f.js "$A"',
                'node --test f.js "$A"',
                'node -e "console.log(1)" "$A"',
                'node -p "1" "$A"'
            ).replace("        run:", "        env:\n          A: x\n          B: y\n        run:")
        ),
        "f.js": "console.log(process.argv[2]);\n",
        "pre.js": "console.log(process.argv[2]);\n",
    });
    const cmd = (i: number) => t.h.all("ShellCommand").filter((n) => n.name === "node")[i];
    const word = (i: number) => t.h.all("Word").filter((n) => t.h.code(n) === '"$A"')[i].id;
    const end = (i: number) => t.f.trace({ from: [word(i)] }).paths.map((p) => `${p.end.kind}: ${p.end.detail}`);

    it("binds the script after options with values; preloads are an explicit boundary", () => {
        for (const i of [0, 1]) {
            expect(t.g.out(cmd(i).id, "CALLS_SCRIPT").map((e) => t.g.node(e.to).name)).toEqual(["f.js"]);
            expect(t.h.props(cmd(i)).preload).toEqual(["./pre.js"]);
            expect(t.path(word(i), stdout(t, "f.js"))).not.toBeNull();
            expect(t.path(word(i), stdout(t, "pre.js"))).toBeNull();
        }
        // An argument f.js does not read ends at the preload boundary (pre.js may read it).
        const extra = t.h.all("Word").find((n) => t.h.code(n) === '"$B"')!.id;
        expect(t.f.trace({ from: [extra] }).paths.map((p) => p.end)).toEqual([
            {
                kind: "unanalysed-preload",
                detail: "argument or environment of node: not read by f.js; the modules node preloads into its process (./pre.js) are not analysed with it",
            },
        ]);
        expect(t.origins(t.h.one("ProcessArgument", { name: "argv[2]", file: "pre.js" }).id)).toEqual([
            "caller ProcessArgument(argv[2])",
        ]);
    });

    it("runs no script with the arguments for --test, -e and -p, each explained", () => {
        expect(end(2)).toEqual([
            "unsupported-language: argument or environment of node: the test runner (--test: test files run as child processes) is not analysed",
        ]);
        expect(end(3)).toEqual([
            "unsupported-language: argument or environment of node: inline code (-e/--eval) is not analysed",
        ]);
        expect(end(4)).toEqual([
            "unsupported-language: argument or environment of node: inline code (-p/--print) is not analysed",
        ]);
        expect(t.g.out(cmd(2).id, "CALLS_SCRIPT")).toEqual([]);
    });
});

describe("I5: a direct eval keeps the models of unshadowed globals (possibly)", () => {
    it("keeps IMPORTS of require and the process / console models, possible", () => {
        const t = js({
            "a.js": 'eval("x = 1");\nconst m = require("./m");\nconsole.log(process.env.X, m);\n',
            "m.js": "",
        });
        expect(imports(t, 'require("./m")')).toEqual([
            'Module(m.js) {"kind":"require","specifier":"./m","resolvedFrom":"extension","certainty":"possible","reason":"inside `with` or in reach of a direct eval(): the name may be bound at run time"}',
        ]);
        expect(calls(t, "console.log(process.env.X, m)")).toEqual(["ExternalReference(console.log) possible"]);
        const x = t.h.one("EnvironmentEntry", { name: "X" }).id;
        expect(t.path(x, stdout(t))!.certainty).toBe("possible");
    });

    it("leaves references outside the eval's function, and indirect eval, exact (precision guards)", () => {
        const t = js(
            'function f() { eval("x"); }\nfunction g() { return process.env.X; }\n(0, eval)("y");\nuse(g());\n'
        );
        expect(
            t.g.out(t.ast("Identifier", "process", 0), "REFERS_TO").map((e) => JSON.parse(e.props!).resolution)
        ).toEqual(["global"]);
        expect(t.path(t.h.one("EnvironmentEntry", { name: "X" }).id, opaque(t, "use"))!.certainty).toBe("definite");
    });
});

describe("I7: require() of a directory with a trailing slash", () => {
    it("loads the directory's index", () => {
        const t = js({
            "sub/a.js": "require('./');\nrequire('../');\nrequire('./lib/');\n",
            "sub/index.js": "",
            "index.js": "",
            "sub/lib/index.js": "",
        });
        const to = (code: string) => imports(t, code).map((s) => s.split(" ")[0]);
        expect(to("require('./')")).toEqual(["Module(sub/index.js)"]);
        expect(to("require('../')")).toEqual(["Module(index.js)"]);
        expect(to("require('./lib/')")).toEqual(["Module(sub/lib/index.js)"]);
    });
});

describe("Docs review: Array.from(x, f) binds f's parameter from x's elements", () => {
    it("reaches the callback parameter from the source argument, not from the global Array", () => {
        const t = js('const x = [process.argv[2]];\nconst y = Array.from(x, (e) => e + "!");\n');
        const param = t.h.all("Parameter").find((p) => p.name === "e")!.id;
        const p = t.path(t.ast("ArrayExpression", "[process.argv[2]]"), param);
        expect(t.kinds(p)).toEqual(["value/DECLARE", "value/REACHES", "member/ELEMENT/enter"]);
        expect(t.origins(param)).not.toContain("global Global(Array)");
        invariants(t.graph);
    });
});

describe("Hub isolation: module variables of shared programs keep invocations apart (orchestrator check)", () => {
    const ctx = (t: ReturnType<typeof js>, n: string) => t.h.all("ContextProperty").find((c) => c.name === n)!.id;
    for (const decl of ["const v = core.getInput('v');", "let v = core.getInput('v'); if (process.env.Z) v = 'z';"])
        it(`one local action called by two steps, its input in a module variable read in run(): ${decl}`, () => {
            const t = js({
                ".github/workflows/w.yml": `on: pull_request\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - id: a\n        uses: ./act\n        with:\n          v: \${{ github.head_ref }}\n      - id: b\n        uses: ./act\n        with:\n          v: \${{ github.base_ref }}\n      - run: echo "\${{ steps.a.outputs.x }} \${{ steps.b.outputs.x }}"\n`,
                "act/action.yml": "name: a\ninputs:\n  v: {}\nruns:\n  using: node20\n  main: index.js\n",
                "act/index.js": `const core = require('@actions/core');\n${decl}\nfunction run() { core.setOutput('x', v); }\nrun();\n`,
            });
            const out = (sid: string) =>
                t.h
                    .all("CallOutput")
                    .find(
                        (c) =>
                            c.name === "x" &&
                            t.g.edges.some((e) => e.rel === "DECLARES" && e.to === c.id && t.g.props(e.from).id === sid)
                    )!.id;
            const [head, base] = [ctx(t, "github.head_ref"), ctx(t, "github.base_ref")];
            // Forward and backward agree: each step's output from its own argument, through run()'s frame and the
            // runner record that leaves the process; never the other step's.
            expect([!!t.path(head, out("a")), !!t.path(base, out("b"))]).toEqual([true, true]);
            expect([t.path(head, out("b")), t.path(base, out("a"))]).toEqual([null, null]);
            expect(t.origins(out("a"))).toContain("platform ContextProperty(github.head_ref)");
            expect(t.origins(out("a"))).not.toContain("platform ContextProperty(github.base_ref)");
            expect(t.origins(out("b"))).not.toContain("platform ContextProperty(github.head_ref)");
            invariants(t.graph);
        });
    for (const decl of ["const arg = process.argv[2];", "let arg = process.argv[2]; if (process.env.Z) arg = 'z';"])
        it(`two node runs of one file, argv in a module variable printed by a function: ${decl}`, () => {
            const t = js({
                ".github/workflows/w.yml": `on: pull_request\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          A: \${{ github.head_ref }}\n          B: \${{ github.base_ref }}\n        run: |\n          x=$(node f.js "$A")\n          y=$(node f.js "$B")\n          echo "$x" > xa\n          echo "$y" > yb\n`,
                "f.js": `${decl}\nfunction show() { console.log(arg); }\nshow();\n`,
            });
            const pe = (c: string) => t.h.all("ParamExp").find((p) => t.h.code(p) === c)!.id;
            const [head, base] = [ctx(t, "github.head_ref"), ctx(t, "github.base_ref")];
            expect([!!t.path(head, pe("$x")), !!t.path(base, pe("$y"))]).toEqual([true, true]);
            expect([t.path(head, pe("$y")), t.path(base, pe("$x"))]).toEqual([null, null]);
            invariants(t.graph);
        });
});
