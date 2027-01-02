// Phase 6, Stage 2: the JavaScript frontend. Discovery, module-system decision, Babel AST rows (types, SON keys,
// locations, comments), syntax diagnostics and graph integration. Fixtures are parsed, never executed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "@babel/parser";
import { afterAll, describe, expect, it } from "vitest";
import { stats } from "../src/commands.js";
import { buildGraph, discover, generate, repositoryFiles } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import { JS_PARSER, sourceTypeOf } from "../src/javascript/frontend.js";
import { nodeId, SCHEMA_VERSION } from "../src/schema.js";
import { GraphDb } from "../src/store.js";
import { FIXTURES, helpers } from "./helpers.js";

const ROOT = `${FIXTURES}phase6`;
const dir = mkdtempSync(join(tmpdir(), "espyal-js-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A graph of `files` (path -> text) with the given package.json files, and lookups over it. */
function build(files: Record<string, string>, packages: Record<string, string> = {}) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const r = buildGraph(sources, "x", undefined, new Map(Object.entries(packages)));
    return { ...r, g: r.graph, h: helpers(r.graph, sources), sources };
}
const jsAst = (g: Graph) => [...g.nodes.values()].filter((n) => n.layer === "ast" && n.language === "javascript");
/** The AST under `id` as indented `key[idx] Type name=… value=…` lines, in SON order. */
const shape = (g: Graph, id: string, depth = 0, label = ""): string[] => {
    const n = g.node(id);
    const name = n.name === null ? "" : ` name=${n.name}`;
    const value = n.value === null ? "" : ` value=${JSON.stringify(n.value)}`;
    return [
        `${"  ".repeat(depth)}${label}${n.type}${name}${value}`,
        ...g.out(id, "SON").flatMap((e) => shape(g, e.to, depth + 1, `${e.key}${e.idx! >= 0 ? `[${e.idx}]` : ""} `)),
    ];
};
const program = (t: ReturnType<typeof build>, file: string) => t.h.out(nodeId("File", file), "CONTAINS")[0];
const where = (n: {
    startOffset: number | null;
    endOffset: number | null;
    line: number | null;
    col: number | null;
}) => [n.startOffset, n.endOffset, n.line, n.col];

describe("javascript frontend: parser", () => {
    it("pins the parser and its version", () => {
        expect(JS_PARSER).toBe("@babel/parser 8.0.4");
        expect(SCHEMA_VERSION).toBe(9);
    });
});

describe("javascript frontend: AST rows", () => {
    it("ingests expressions with Babel types, SON keys and indexes, names and values", () => {
        const t = build({ "a.js": "const a = b?.c ?? `t${d}`;\n" });
        expect(shape(t.g, program(t, "a.js").id)).toEqual([
            "Program",
            "  body[0] VariableDeclaration",
            "    declarations[0] VariableDeclarator",
            "      id Identifier name=a",
            "      init LogicalExpression",
            "        left OptionalMemberExpression",
            "          object Identifier name=b",
            "          property Identifier name=c",
            "        right TemplateLiteral",
            "          expressions[0] Identifier name=d",
            '          quasis[0] TemplateElement value="t"',
            '          quasis[1] TemplateElement value=""',
        ]);
        const h = t.h;
        expect(h.props(h.one("Program"))).toEqual({ sourceType: "script" });
        expect(h.props(h.one("VariableDeclaration"))).toEqual({ kind: "const" });
        expect(h.props(h.one("LogicalExpression"))).toEqual({ operator: "??" });
        expect(h.props(h.one("OptionalMemberExpression"))).toEqual({ computed: false, optional: true });
        expect(h.all("TemplateElement").map((n) => h.props(n))).toEqual([
            { raw: "t", tail: false },
            { raw: "", tail: true },
        ]);
        // Ids are structural: type, language, file and the path of field / index keys from the Program.
        expect(h.one("Program").id).toBe(nodeId("Program", "javascript", "a.js", "p"));
        expect(h.one("Identifier", { name: "a" }).id).toBe(
            nodeId("Identifier", "javascript", "a.js", "p/body/0/declarations/0/id")
        );
        for (const n of jsAst(t.g)) expect(n).toMatchObject({ layer: "ast", language: "javascript", file: "a.js" });
    });

    it("ingests modules and classes: imports, private members, methods", () => {
        const t = build({
            "m.mjs": 'import x, { y as z } from "m";\nexport default class C { #p = 1; static m() {} }\n',
        });
        expect(shape(t.g, program(t, "m.mjs").id)).toEqual([
            "Program",
            "  body[0] ImportDeclaration",
            "    specifiers[0] ImportDefaultSpecifier",
            "      local Identifier name=x",
            "    specifiers[1] ImportSpecifier",
            "      imported Identifier name=y",
            "      local Identifier name=z",
            '    source StringLiteral name="m" value="m"',
            "  body[1] ExportDefaultDeclaration",
            "    declaration ClassDeclaration",
            "      id Identifier name=C",
            "      body ClassBody",
            "        body[0] ClassPrivateProperty",
            "          key PrivateName",
            "            id Identifier name=p",
            '          value NumericLiteral name=1 value="1"',
            "        body[1] ClassMethod",
            "          key Identifier name=m",
            "          body BlockStatement",
        ]);
        expect(t.h.props(t.h.one("Program"))).toEqual({ sourceType: "module" });
        expect(t.h.props(t.h.one("ClassMethod"))).toEqual({
            static: true,
            kind: "method",
            computed: false,
            generator: false,
            async: false,
        });
    });

    it("keeps directives, the hashbang, literal kinds, regex, BigInt and parentheses", () => {
        const t = build({
            "bin/cli": '#!/usr/bin/env node\n"use strict";\nconst r = [/a+/gu, 1_0n, (true), null, 0x1f];\n',
        });
        expect(shape(t.g, program(t, "bin/cli").id)).toEqual([
            "Program",
            '  interpreter InterpreterDirective value="/usr/bin/env node"',
            "  body[0] VariableDeclaration",
            "    declarations[0] VariableDeclarator",
            "      id Identifier name=r",
            "      init ArrayExpression",
            '        elements[0] RegExpLiteral name=/a+/gu value="a+"',
            '        elements[1] BigIntLiteral name=1_0n value="10"',
            '        elements[2] BooleanLiteral value="true"',
            "        elements[3] NullLiteral",
            '        elements[4] NumericLiteral name=0x1f value="31"',
            "  directives[0] Directive",
            '    value DirectiveLiteral name="use strict" value="use strict"',
        ]);
        expect(t.h.props(t.h.one("RegExpLiteral"))).toEqual({ flags: "gu" });
        expect(t.h.props(t.h.one("BooleanLiteral"))).toEqual({ parenthesized: true });
    });

    it("skips array holes but keeps the array index", () => {
        const t = build({ "h.js": "const [, b] = c;\n" });
        const pattern = t.h.one("ArrayPattern");
        expect(t.g.out(pattern.id, "SON").map((e) => [e.key, e.idx, t.g.node(e.to).name])).toEqual([
            ["elements", 1, "b"],
        ]);
    });

    it("has a row for every Babel node, each with exactly one SON parent except the Program", () => {
        const r = generate(ROOT);
        const g = r.graph;
        const count = (n: unknown): number =>
            n && typeof n === "object"
                ? Array.isArray(n)
                    ? n.reduce((a, c) => a + count(c), 0)
                    : ("type" in n && typeof n.type === "string" ? 1 : 0) +
                      Object.entries(n)
                          .filter(([k]) => k !== "loc" && k !== "extra" && k !== "comments" && k !== "errors")
                          .reduce((a, [, v]) => a + count(v), 0)
                : 0;
        const ast = jsAst(g).filter((n) => !n.type.startsWith("Comment"));
        for (const f of r.js.filter((x) => x.root)) {
            const text = r.sources.find((s) => s.path === f.file)!.text;
            const expected = count(
                parse(text, { sourceType: "unambiguous", errorRecovery: true, attachComment: false }).program
            );
            expect([f.file, ast.filter((n) => n.file === f.file).length]).toEqual([f.file, expected]);
        }
        const ids = new Set(ast.map((n) => n.id));
        const parents = new Map<string, number>();
        for (const e of g.edges) if (e.rel === "SON" && ids.has(e.to)) parents.set(e.to, (parents.get(e.to) ?? 0) + 1);
        for (const n of ast) {
            if (n.type === "Program") {
                expect(parents.get(n.id)).toBeUndefined();
                expect(
                    helpers(g, r.sources)
                        .into(n.id, "CONTAINS")
                        .map((f) => f.type)
                ).toEqual(["File"]);
            } else expect([n.type, parents.get(n.id)]).toEqual([n.type, 1]);
        }
        expect(g.dangling()).toEqual([]);
        // The exported node lists match the rows: pre-order, parent links, keys.
        for (const f of r.js.filter((x) => x.root)) {
            expect(f.nodes[0]).toMatchObject({ id: f.root, type: "Program", parent: null, key: "", idx: -1 });
            for (const n of f.nodes.slice(1)) {
                const e = g.out(n.parent!.id, "SON").find((x) => x.to === n.id)!;
                expect([e.key, e.idx]).toEqual([n.key, n.idx]);
                expect(g.node(n.id)).toMatchObject({ startOffset: n.start, endOffset: n.end, type: n.native.type });
            }
        }
    });
});

describe("javascript frontend: locations", () => {
    const r = generate(ROOT);
    const h = helpers(r.graph, r.sources);
    const ident = (file: string, name: string) => h.all("Identifier", { file, name });

    it("uses UTF-16 offsets, 1-based lines and 0-based columns after astral characters", () => {
        // `const s = "😀🚀"; const marker = 1;` — each emoji is two UTF-16 code units.
        expect(ident("syntax/astral.js", "marker").map(where)).toEqual([
            [24, 30, 1, 24],
            [50, 56, 2, 14],
        ]);
        expect(ident("syntax/astral.js", "after").map(where)).toEqual([[42, 47, 2, 6]]);
        const s = h.one("StringLiteral", { file: "syntax/astral.js" });
        expect([s.value, ...where(s), s.endLine, s.endCol]).toEqual(["😀🚀", 10, 16, 1, 10, 1, 16]);
        for (const n of jsAst(r.graph)) if (n.type === "Identifier") expect(h.code(n)).toBe(n.name);
    });

    it("handles CRLF line endings", () => {
        expect(ident("syntax/crlf.js", "marker").map(where)).toEqual([[44, 50, 3, 6]]);
        const c = h.one("CommentLine", { file: "syntax/crlf.js" });
        expect([c.value, ...where(c), c.endCol]).toEqual([" CRLF line endings", 0, 20, 1, 0, 20]);
    });

    it("counts lines by LF only, like every other Espyal row (Babel would also break at a lone CR)", () => {
        const t = build({ "cr.js": "a;\rb;" });
        expect(where(t.h.one("Identifier", { name: "b" }))).toEqual([3, 4, 1, 3]);
    });

    it("locates the repository File over the whole text", () => {
        const f = h.one("File", { name: "syntax/crlf.js" });
        const text = r.sources.find((s) => s.path === "syntax/crlf.js")!.text;
        expect([f.layer, f.language, f.startOffset, f.endOffset, f.endLine]).toEqual([
            "repository",
            "javascript",
            0,
            text.length,
            4,
        ]);
    });
});

describe("javascript frontend: comments", () => {
    it("keeps comments as CommentLine / CommentBlock rows contained by the File, in order", () => {
        const r = generate(ROOT);
        const g = r.graph;
        const file = nodeId("File", "syntax/comments.js");
        const comments = g
            .out(file, "CONTAINS")
            .filter((e) => e.key === "comment")
            .map((e) => {
                const n = g.node(e.to);
                return [e.idx, n.type, n.value, n.line, n.col];
            });
        expect(comments).toEqual([
            [0, "CommentLine", " line comment", 2, 0],
            [1, "CommentBlock", "* JSDoc block\n * @param {string} s\n ", 3, 0],
            [2, "CommentBlock", " inline ", 6, 13],
            [3, "CommentLine", " trailing", 7, 14],
        ]);
        // Not attached to nodes, no SON edges: the File is the only owner.
        const ids = g
            .out(file, "CONTAINS")
            .filter((e) => e.key === "comment")
            .map((e) => e.to);
        expect(g.edges.filter((e) => ids.includes(e.to)).map((e) => e.rel)).toEqual([
            "CONTAINS",
            "CONTAINS",
            "CONTAINS",
            "CONTAINS",
        ]);
        expect(r.js.find((f) => f.file === "syntax/comments.js")!.comments.map((c) => c.id)).toEqual(ids);
    });
});

describe("javascript frontend: module system", () => {
    const pk = (o: object) => JSON.stringify(o);

    it("decides by extension, then the nearest package.json, then unambiguous", () => {
        const packages = new Map([
            ["package.json", pk({ type: "module" })],
            ["lib/package.json", pk({ type: "commonjs" })],
            ["lib/plain/package.json", pk({ name: "no-type" })],
            ["bad/package.json", "{ not json"],
        ]);
        const at = (p: string) => sourceTypeOf(p, packages);
        expect(at("x.mjs")).toEqual({ sourceType: "module", sourceTypeFrom: "extension" });
        expect(at("lib/x.cjs")).toEqual({ sourceType: "commonjs", sourceTypeFrom: "extension" });
        expect(at("src/a/b.js")).toEqual({
            sourceType: "module",
            sourceTypeFrom: "package.json",
            packageJson: "package.json",
        });
        expect(at("lib/x.js")).toEqual({
            sourceType: "commonjs",
            sourceTypeFrom: "package.json",
            packageJson: "lib/package.json",
        });
        // The nearest package.json ends the search even without "type" (the root's "module" does not apply).
        expect(at("lib/plain/deep/x.js")).toEqual({
            sourceType: "unambiguous",
            sourceTypeFrom: "default",
            packageJson: "lib/plain/package.json",
        });
        expect(at("bad/x.js")).toEqual({
            sourceType: "unambiguous",
            sourceTypeFrom: "default",
            packageJson: "bad/package.json",
        });
        expect(at("bin/tool")).toEqual({
            sourceType: "module",
            sourceTypeFrom: "package.json",
            packageJson: "package.json",
        });
        expect(sourceTypeOf("x.js", new Map())).toEqual({ sourceType: "unambiguous", sourceTypeFrom: "default" });
    });

    it("records the decision on the File and parses accordingly", () => {
        const t = build(
            {
                "esm/a.js": "export const a = 1;\n",
                "esm/old.cjs": "return;\n",
                "plain.js": "const x = await 1;\n",
                "script.js": "if (x) return;\nnew.target;\n",
            },
            { "esm/package.json": pk({ type: "module" }) }
        );
        const file = (p: string) => t.h.props(t.h.one("File", { name: p }));
        const prog = (p: string) => t.h.props(program(t, p)).sourceType;
        expect([file("esm/a.js"), prog("esm/a.js")]).toEqual([
            { sourceType: "module", sourceTypeFrom: "package.json", packageJson: "esm/package.json" },
            "module",
        ]);
        expect([file("esm/old.cjs"), prog("esm/old.cjs")]).toEqual([
            { sourceType: "commonjs", sourceTypeFrom: "extension" },
            "script",
        ]);
        // Unambiguous: top-level await is ESM syntax; otherwise CommonJS (a top-level return is legal there).
        expect([file("plain.js"), prog("plain.js")]).toEqual([
            { sourceType: "unambiguous", sourceTypeFrom: "default" },
            "module",
        ]);
        expect(prog("script.js")).toBe("script");
        expect(t.h.all("Diagnostic")).toEqual([]);
    });

    it("reads only the package.json files of the repository snapshot", () => {
        const r = generate(ROOT);
        const h = helpers(r.graph, r.sources);
        expect(h.props(h.one("File", { name: "esm-pkg/index.js" }))).toEqual({
            sourceType: "module",
            sourceTypeFrom: "package.json",
            packageJson: "esm-pkg/package.json",
        });
        expect(h.props(h.one("File", { name: "esm-pkg/sub/main.js" }))).toEqual({
            sourceType: "unambiguous",
            sourceTypeFrom: "default",
            packageJson: "esm-pkg/sub/package.json",
        });
        // package.json files decide, but are neither sources nor File nodes.
        expect(r.sources.map((s) => s.path).filter((p) => p.endsWith(".json"))).toEqual([]);
        expect(h.all("File").filter((f) => f.name!.endsWith(".json"))).toEqual([]);
        expect(h.all("Diagnostic", { file: "esm-pkg/sub/main.js" })).toEqual([]);
    });
});

describe("javascript frontend: syntax errors and limits", () => {
    const r = generate(ROOT);
    const h = helpers(r.graph, r.sources);

    it("reports recovered errors as located JS_SYNTAX diagnostics and keeps the AST", () => {
        const diags = h.all("Diagnostic", { file: "syntax/recovered.js" });
        expect(diags.map((d) => [d.name, d.value, d.language, h.props(d), ...where(d)])).toEqual([
            [
                "JS_SYNTAX",
                "Identifier 'dup' has already been declared.",
                "javascript",
                { severity: "error" },
                91,
                92,
                3,
                4,
            ],
            [
                "JS_SYNTAX",
                "Missing initializer in const declaration.",
                "javascript",
                { severity: "error" },
                113,
                114,
                4,
                13,
            ],
        ]);
        const file = h.one("File", { name: "syntax/recovered.js" });
        expect(h.out(file.id, "CONTAINS").map((n) => n.type)).toEqual([
            "Diagnostic",
            "Diagnostic",
            "Program",
            "CommentLine",
        ]);
        expect(h.props(file).parseError).toBeUndefined();
        expect(h.all("FunctionDeclaration", { file: "syntax/recovered.js" })).toHaveLength(1);
        expect(r.js.find((f) => f.file === "syntax/recovered.js")!.errors.map((e) => e.reasonCode)).toEqual([
            "VarRedeclaration",
            "DeclarationMissingInitializer",
        ]);
    });

    it.each(['import("a", , );', "async(,) => 1;"])("keeps a failure of the parser to its own code: %s", (code) => {
        const t = build({ "bad.js": code, "good.js": "f();" });
        expect(t.h.all("Diagnostic", { name: "JS_SYNTAX" }).map((n) => n.file)).toEqual(["bad.js"]);
        expect(program(t, "good.js").type).toBe("Program");
    });

    it("analyses around a pattern part that the parser left out", () => {
        const t = build({ "a.js": "({ get a() {} } = x);\n(({ m() {} }) => 0)(x);\n[b] = y;\n" });
        expect(t.h.all("Diagnostic", { name: "JS_SYNTAX" }).length).toBeGreaterThan(0);
        expect(t.h.all("Identifier", { name: "b" })).toHaveLength(1);
    });

    it("takes an environment variable's name as it is, also `constructor`", () => {
        const t = build({ "a.js": "f(process.env.constructor, process.env.__proto__);\n" });
        expect(t.node.programs.get("a.js")!.env).toHaveProperty("constructor");
    });

    it("reports a fatal error without AST and marks the File", () => {
        const file = h.one("File", { name: "syntax/fatal.js" });
        expect(h.props(file)).toEqual({
            sourceType: "unambiguous",
            sourceTypeFrom: "default",
            parseError: 'Unexpected token, expected ","',
        });
        const [d] = h.out(file.id, "CONTAINS");
        expect([d.type, d.name, d.value, ...where(d)]).toEqual([
            "Diagnostic",
            "JS_SYNTAX",
            'Unexpected token, expected ","',
            79,
            80,
            3,
            11,
        ]);
        expect(h.out(file.id, "CONTAINS")).toHaveLength(1);
        expect(jsAst(r.graph).filter((n) => n.file === "syntax/fatal.js")).toEqual([]);
        expect(r.js.find((f) => f.file === "syntax/fatal.js")).toMatchObject({ root: null, nodes: [], fatal: true });
    });

    it("does not parse files larger than 1 MiB", () => {
        const big = "// bundled\n" + "x;".repeat(2 ** 19);
        const t = build({ "dist/index.js": big, "ok.js": "x;" });
        const file = t.h.one("File", { name: "dist/index.js" });
        expect(t.h.props(file)).toEqual({
            sourceType: "unambiguous",
            sourceTypeFrom: "default",
            notParsed: `larger than 1048576 bytes (${big.length} bytes)`,
        });
        const [d] = t.h.out(file.id, "CONTAINS");
        expect([d.name, d.value, t.h.props(d), ...where(d)]).toEqual([
            "JS_NOT_PARSED",
            `JavaScript file not parsed: larger than 1048576 bytes (${big.length} bytes)`,
            { severity: "info" },
            0,
            10,
            1,
            0,
        ]);
        expect(jsAst(t.g).filter((n) => n.file === "dist/index.js")).toEqual([]);
        expect(t.summary.diagnostics).toBe(1);
        expect(t.js.map((f) => [f.file, f.notParsed !== null, f.root !== null])).toEqual([
            ["dist/index.js", true, false],
            ["ok.js", false, true],
        ]);
    });
});

describe("javascript frontend: discovery and graph integration", () => {
    it("discovers .js/.mjs/.cjs files and extensionless files with a node shebang", () => {
        const found = discover(ROOT, repositoryFiles(ROOT));
        expect(found).toContain("tool");
        expect(found).not.toContain("pytool");
        expect(found.filter((p) => /\.(js|mjs|cjs)$/.test(p))).toHaveLength(13);
        expect(found.filter((p) => p.endsWith(".json"))).toEqual([]);
    });

    it("orders repository files YAML, shell, JavaScript, and builds deterministically", () => {
        const files = {
            "z.yml": "a: 1\n",
            "b.js": "f();\n",
            "a.sh": "echo hi\n",
            "bin/run": "#!/usr/bin/env node\nf();\n",
            "bin/sh": "#!/bin/sh\necho\n",
        };
        const a = build(files);
        const repo = a.h.one("Repository");
        expect(a.g.out(repo.id, "CONTAINS").map((e) => [e.idx, a.g.node(e.to).name, a.g.node(e.to).language])).toEqual([
            [0, "z.yml", "yaml"],
            [1, "a.sh", "bash"],
            [2, "bin/sh", "bash"],
            [3, "b.js", "javascript"],
            [4, "bin/run", "javascript"],
        ]);
        const b = build(files);
        expect([...b.g.nodes.keys()]).toEqual([...a.g.nodes.keys()]);
        expect(b.g.edges).toEqual(a.g.edges);
        expect([...b.g.nodes.values()]).toEqual([...a.g.nodes.values()]);
    });

    it("parses a .js file whatever its shebang", () => {
        const t = build({ "x.js": "#!/bin/bash\nf();\n" });
        expect(t.h.one("File").language).toBe("javascript");
        expect(t.h.one("InterpreterDirective").value).toBe("/bin/bash");
    });

    it("keeps a shell script's CALLS_SCRIPT to the parsed JS File, without a duplicate File", () => {
        const wf = [
            "on: push",
            "jobs:",
            "  j:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - run: node scripts/x.js",
            "",
        ].join("\n");
        const t = build({ ".github/workflows/w.yml": wf, "scripts/x.js": "console.log(1);\n" });
        const files = t.h.all("File", { name: "scripts/x.js" });
        expect(files.map((f) => [f.layer, f.language, t.h.props(f)])).toEqual([
            ["repository", "javascript", { sourceType: "unambiguous", sourceTypeFrom: "default" }],
        ]);
        const calls = t.g.edges.filter((e) => e.rel === "CALLS_SCRIPT");
        expect(calls.map((e) => [t.g.node(e.from).name, e.to, JSON.parse(e.props!)])).toEqual([
            [
                "node",
                files[0].id,
                { mode: "interpreter", interpreter: "node", language: "javascript", workspace: "assumed-checkout" },
            ],
        ]);
        expect(t.h.out(files[0].id, "CONTAINS").map((n) => n.type)).toEqual(["Program"]);
        const repo = t.h.one("Repository");
        expect(t.g.out(repo.id, "CONTAINS").filter((e) => e.to === files[0].id)).toHaveLength(1);
        expect(t.g.dangling()).toEqual([]);
    });

    it("stores Meta.jsParser and the schema version, and counts JavaScript in stats", async () => {
        const r = generate(ROOT);
        const path = join(dir, "js.db");
        await GraphDb.write(path, r.graph, r.sources, {});
        const db = await GraphDb.open(path);
        try {
            const s = await stats(db, path);
            expect([s.meta.jsParser, s.meta.schemaVersion]).toEqual(["@babel/parser 8.0.4", "9"]);
            expect(s.javascript).toEqual({
                files: 14,
                parsed: 13,
                notParsed: 0,
                syntaxErrors: 2,
                astNodes: jsAst(r.graph).length,
            });
            // Stage 3 resolves every call and import (an explicit target for each), so the stats count them.
            expect(s.relationships).toMatchObject({ CALLS: 18, IMPORTS: 7 });
        } finally {
            await db.close();
        }
    });
});
