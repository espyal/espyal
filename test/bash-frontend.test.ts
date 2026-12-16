import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mask, SHELL_PARSER } from "../src/bash/frontend.js";
import { stats } from "../src/commands.js";
import { buildGraph, generate } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import type { NodeRow } from "../src/schema.js";
import { GraphDb } from "../src/store.js";
import { FIXTURES, helpers, single } from "./helpers.js";

const wf = (lines: string[]) => single(lines.join("\n") + "\n", ".github/workflows/w.yml");
const steps = (...runs: string[]) =>
    wf(["on: push", "jobs:", "  j:", "    runs-on: ubuntu-latest", "    steps:", ...runs]);
const bashAst = (g: Graph) => [...g.nodes.values()].filter((n) => n.layer === "ast" && n.language === "bash");
/** The AST under `id` as indented `key[idx] Type "value"` lines, in SON order. */
const shape = (g: Graph, id: string, depth = 0, label = ""): string[] => {
    const n = g.node(id);
    const line = `${"  ".repeat(depth)}${label}${n.type}${n.value === null ? "" : ` ${JSON.stringify(n.value)}`}`;
    return [
        line,
        ...g.out(id, "SON").flatMap((e) => shape(g, e.to, depth + 1, `${e.key}${e.idx! >= 0 ? `[${e.idx}]` : ""} `)),
    ];
};

describe("bash frontend: inline run scripts", () => {
    it("pins the parser and its version", () => {
        expect(SHELL_PARSER).toBe("sh-syntax 0.8.7");
    });

    it("parses a run script under its YAML scalar and its Script", () => {
        const { graph: g, h } = steps("      - run: echo hi > out.txt");
        const script = h.one("Script");
        expect(h.props(script)).toEqual({
            dialect: "bash",
            support: "bash",
            shellReason: "default shell on Linux/macOS: bash -e {0} (sh -e {0} when bash is not installed)",
            opaque: false, // parsed and analysed (Phase 4)
        });
        const [root] = h.out(script.id, "CONTAINS");
        expect(root).toMatchObject({ type: "File", layer: "ast", language: "bash", file: ".github/workflows/w.yml" });
        expect(h.props(root)).toEqual({ dialect: "bash", name: "" });
        const scalar = h.out(script.id, "DERIVED_FROM")[0];
        expect(g.out(scalar.id, "SON").map((e) => [e.to, e.key, e.idx])).toEqual([[root.id, "script", -1]]);
        expect(h.code(root)).toBe("echo hi > out.txt");
        const redirect = h.one("Redirect");
        expect(h.code(redirect)).toBe("> out.txt");
        expect(h.props(redirect)).toMatchObject({ op: 63, opName: "RdrOut", opPos: redirect.startOffset });
        // Every node is in the file, inside the scalar, with exact text.
        for (const n of bashAst(g)) {
            expect(n.startOffset! >= scalar.startOffset! && n.endOffset! <= scalar.endOffset!).toBe(true);
            expect(h.props(n).precision).toBeUndefined();
            if (n.type === "Lit") expect(h.code(n)).toBe(n.value);
        }
    });

    it("maps nodes of block literal and folded scalars back to the YAML file", () => {
        const {
            graph: g,
            h,
            sources,
        } = steps(
            "      - run: |",
            "          echo one",
            "          if true; then",
            "            echo two",
            "          fi",
            "      - run: >",
            "          echo three",
            "          four",
            ""
        );
        const [literal, folded] = h.all("Script").map((s) => h.out(s.id, "CONTAINS")[0]);
        const text = sources[0].text;
        // Statements on one line map exactly; nodes across lines keep exact bounds ("span": indentation differs).
        const ifClause = h.one("IfClause");
        expect(h.code(ifClause)).toBe("if true; then\n            echo two\n          fi");
        expect(h.props(ifClause).precision).toBe("span");
        expect([ifClause.line, ifClause.col, ifClause.endLine, ifClause.endCol]).toEqual([8, 10, 10, 12]);
        expect(h.props(literal).precision).toBe("span");
        const two = h.one("Lit", { value: "two" });
        expect([two.startOffset, two.line, two.col]).toEqual([text.indexOf("two"), 9, 17]);
        expect(h.props(two).precision).toBeUndefined();
        // Folded: `four` is on its own source line but the same command; the CallExpr spans the fold.
        const four = h.one("Lit", { value: "four" });
        expect([four.startOffset, four.line, four.col]).toEqual([text.indexOf("four"), 13, 10]);
        const call = h.into(h.into(four.id, "SON")[0].id, "SON")[0];
        expect(call.type).toBe("CallExpr");
        expect(h.code(call)).toBe("echo three\n          four");
        expect(h.props(call).precision).toBe("span");
        expect(h.code(folded)).toBe("echo three\n          four");
        // Token positions are file offsets too: `valueEnd` of `three` ends at `e`, not inside the next indentation.
        const three = h.one("Lit", { value: "three" });
        expect([h.props(three).valuePos, h.props(three).valueEnd]).toEqual([three.startOffset, three.endOffset]);
        for (const n of bashAst(g)) if (n.type === "Lit") expect(h.code(n)).toBe(n.value);
    });

    it("keeps UTF-16 offsets exact after non-ASCII text", () => {
        const { h, sources } = steps('      - run: echo "héllo 日本 🎉"; x=1');
        const assign = h.one("Assign");
        const text = sources[0].text;
        expect(h.code(assign)).toBe("x=1");
        expect(assign.startOffset).toBe(text.indexOf("x=1"));
        // Line 6; column in UTF-16 units: `      - run: ` (13) + `echo "héllo 日本 🎉"; ` (20).
        expect([assign.line, assign.col, assign.endLine, assign.endCol]).toEqual([6, 33, 6, 36]);
        expect(h.code(h.one("DblQuoted"))).toBe('"héllo 日本 🎉"');
    });

    it("keeps comments and heredoc bodies as native nodes", () => {
        const { graph: g, h } = steps(
            "      - run: |",
            "          # header",
            '          cat <<EOF >> "$GITHUB_ENV"',
            "          v=$X $(id)",
            "          EOF",
            "          cat <<'Q'",
            "          $raw",
            "          Q"
        );
        expect(h.one("Comment").value).toBe(" header");
        const [unquoted, quoted] = h.all("Redirect").filter((r) => h.props(r).opName === "Hdoc");
        const body = (r: NodeRow) =>
            g
                .out(r.id, "SON")
                .filter((e) => e.key === "hdoc")
                .flatMap((e) => h.out(e.to, "SON"));
        expect(body(unquoted).map((n) => [n.type, n.value])).toEqual([
            ["Lit", "v="],
            ["ParamExp", null],
            ["Lit", " "],
            ["CmdSubst", null],
            ["Lit", "\n"],
        ]);
        expect(body(quoted).map((n) => [n.type, n.value])).toEqual([["Lit", "$raw\n"]]);
        expect(h.all("Redirect").map((r) => h.props(r).opName)).toEqual(["Hdoc", "AppOut", "Hdoc"]);
    });

    it("pins the AST shape of a representative script", () => {
        const { graph: g, h } = steps(
            "      - run: |",
            '          for f in *.txt; do [ -n "$f" ] && echo "${f%.txt}" | tr a b; done',
            "          x=$((1 + 2)) # sum"
        );
        expect(shape(g, h.out(h.one("Script").id, "CONTAINS")[0].id)).toEqual([
            "File",
            "  stmts[0] Stmt",
            "    cmd ForClause",
            "      loop WordIter",
            '        name Lit "f"',
            "        items[0] Word",
            '          parts[0] Lit "*.txt"',
            "      do[0] Stmt",
            "        cmd BinaryCmd",
            "          x Stmt",
            "            cmd CallExpr",
            "              args[0] Word",
            '                parts[0] Lit "["',
            "              args[1] Word",
            '                parts[0] Lit "-n"',
            "              args[2] Word",
            "                parts[0] DblQuoted",
            "                  parts[0] ParamExp",
            '                    param Lit "f"',
            "              args[3] Word",
            '                parts[0] Lit "]"',
            "          y Stmt",
            "            cmd BinaryCmd",
            "              x Stmt",
            "                cmd CallExpr",
            "                  args[0] Word",
            '                    parts[0] Lit "echo"',
            "                  args[1] Word",
            "                    parts[0] DblQuoted",
            "                      parts[0] ParamExp",
            '                        param Lit "f"',
            "                        exp.word Word",
            '                          parts[0] Lit ".txt"',
            "              y Stmt",
            "                cmd CallExpr",
            "                  args[0] Word",
            '                    parts[0] Lit "tr"',
            "                  args[1] Word",
            '                    parts[0] Lit "a"',
            "                  args[2] Word",
            '                    parts[0] Lit "b"',
            "  stmts[1] Stmt",
            '    comments[0] Comment " sum"',
            "    cmd CallExpr",
            "      assigns[0] Assign",
            '        name Lit "x"',
            "        value Word",
            "          parts[0] ArithmExp",
            "            x BinaryArithm",
            "              x Word",
            '                parts[0] Lit "1"',
            "              y Word",
            '                parts[0] Lit "2"',
        ]);
        expect(h.props(h.one("BinaryArithm"))).toMatchObject({ op: 81, opName: "Add" });
        expect(h.all("BinaryCmd").map((b) => h.props(b).opName)).toEqual(["AndStmt", "Pipe"]);
        expect(h.props(h.all("ParamExp")[1])).toMatchObject({ "exp.op": 89, "exp.opName": "RemSmallSuffix" });
    });

    it("builds the same ids and edges every time", () => {
        const lines = ["      - run: |", '          echo "${{ github.ref }}" $X', "          f() { :; }"];
        const a = steps(...lines).graph;
        const b = steps(...lines).graph;
        expect([...b.nodes.keys()]).toEqual([...a.nodes.keys()]);
        expect(b.edges).toEqual(a.edges);
        expect(bashAst(a).length).toBeGreaterThan(10);
    });
});

describe("bash frontend: interpolations", () => {
    const lines = [
        "      - run: |",
        "          echo ${{ inputs.unquoted }}",
        '          echo "x${{ inputs.double }}"',
        "          echo 'q${{ inputs.single }}'",
        "          echo $'${{ inputs.ansi }}'",
        "          X=${{ inputs.assign }}",
        "          echo $X${{ inputs.adjacent }}",
        "          ${{ inputs.cmd }} --flag > ${{ inputs.target }}",
        "          cat <<EOF",
        "          v=${{ inputs.heredoc }}",
        "          EOF",
        "          cat <<'Q'",
        "          ${{ inputs.quotedHeredoc }}",
        "          Q",
        `          echo "\${{ format('{0}}', inputs.braces) }}"`,
        "          echo ${{ inputs.multi",
        "            || 'x' }} done",
        '          echo "$(echo ${{ inputs.substituted }})" # ${{ inputs.comment }}',
        "          case $1 in ${{ inputs.pattern }}) echo $(( ${{ inputs.arith }} + 1 ));; esac",
    ];
    const { graph: g, h, sources } = steps(...lines);
    const text = sources[0].text;
    const script = h.one("Script");
    const at = (n: NodeRow) => text.slice(...(h.props(n).placeholder as [number, number]));

    it("gives every expression one Interpolation with its quoting and context", () => {
        const rows = h.all("Interpolation").map((n) => {
            const p = h.props(n);
            return [g.node(p.expression).value, p.quoting, p.context, h.out(n.id, "DERIVED_FROM")[0].type, h.code(n)];
        });
        expect(rows).toEqual([
            ["inputs.unquoted", "unquoted", "argument", "Lit", "${{ inputs.unquoted }}"],
            ["inputs.double", "double", "argument", "Lit", "x${{ inputs.double }}"],
            ["inputs.single", "single", "argument", "SglQuoted", "'q${{ inputs.single }}'"],
            ["inputs.ansi", "ansi-c", "argument", "SglQuoted", "$'${{ inputs.ansi }}'"],
            ["inputs.assign", "unquoted", "assignment", "Lit", "${{ inputs.assign }}"],
            ["inputs.adjacent", "unquoted", "argument", "Lit", "${{ inputs.adjacent }}"],
            ["inputs.cmd", "unquoted", "command-name", "Lit", "${{ inputs.cmd }}"],
            ["inputs.target", "unquoted", "redirect-target", "Lit", "${{ inputs.target }}"],
            // A heredoc body Lit ends before the terminator line (sh-syntax runs it on over it; cut in the frontend).
            ["inputs.heredoc", "heredoc", "heredoc-body", "Lit", "v=${{ inputs.heredoc }}\n"],
            ["inputs.quotedHeredoc", "heredoc-quoted", "heredoc-body", "Lit", "${{ inputs.quotedHeredoc }}\n"],
            ["format('{0}}', inputs.braces)", "double", "argument", "Lit", "${{ format('{0}}', inputs.braces) }}"],
            ["inputs.multi\n  || 'x'", "unquoted", "argument", "Lit", "${{ inputs.multi\n            || 'x' }}"],
            ["inputs.substituted", "unquoted", "argument", "Lit", "${{ inputs.substituted }}"],
            ["inputs.comment", "comment", "other", "Comment", "# ${{ inputs.comment }}"],
            ["inputs.pattern", "unquoted", "case-pattern", "Lit", "${{ inputs.pattern }}"],
            ["inputs.arith", "unquoted", "arithmetic", "Lit", "${{ inputs.arith }}"],
        ]);
        for (const n of h.all("Interpolation")) {
            const expr = g.node(h.props(n).expression);
            // The placeholder is the expression's own source text; the node is the bash node around it.
            expect(at(n)).toBe(h.props(expr).raw);
            expect(h.out(n.id, "DERIVED_FROM")[0]).toMatchObject({
                startOffset: n.startOffset,
                endOffset: n.endOffset,
                line: n.line,
                col: n.col,
            });
            expect(n).toMatchObject({ layer: "semantic", language: "bash" });
            expect(g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === n.id)).toEqual([
                {
                    rel: "FLOWS_TO",
                    from: expr.id,
                    to: n.id,
                    key: null,
                    idx: null,
                    props: JSON.stringify({
                        kind: "interpolate",
                        certainty: "definite",
                        via: "INTERPOLATES",
                        channel: "command-text",
                    }),
                },
            ]);
            // The Phase 3 flow into the opaque Script stays.
            expect(h.out(expr.id, "FLOWS_TO").map((x) => x.type)).toEqual(["Interpolation", "Script"]);
        }
        // Mapping precision of the placeholder, and (copied with the location) of the node it is derived from.
        const precisions = h.all("Interpolation").map((n) => [h.props(n).placeholderPrecision, h.props(n).precision]);
        // The heredoc body Lits end before their terminator line: no longer over the next line's indentation (span).
        expect(precisions.filter(([a, b]) => a || b).map(([a, b]) => `${a}/${b}`)).toEqual(["span/span"]);
        expect(h.props(h.all("Interpolation")[1]).breakout).toEqual(['"', "$", "`", "\\"]);
        expect(h.props(h.all("Interpolation")[2]).breakout).toEqual(["'"]);
    });

    it("never turns a placeholder into a parameter expansion", () => {
        const spans = h.all("Interpolation").map((n) => h.props(n).placeholder as [number, number]);
        const params = h.all("ParamExp");
        expect(params.map((p) => h.code(p))).toEqual(["$X", "$1"]);
        for (const p of params)
            for (const [s, e] of spans) expect(p.endOffset! <= s || p.startOffset! >= e, h.code(p)).toBe(true);
        // `$X${{ y }}`: the placeholder starts with `.`, so it cannot extend the name X.
        expect(h.one("Lit", { value: "." + "_".repeat("${{ inputs.adjacent }}".length - 1) })).toBeTruthy();
        expect(h.into(h.into(h.all("ParamExp")[0].id, "SON")[0].id, "SON")[0].type).toBe("CallExpr");
    });

    it("masks with same-length placeholders that cannot extend a name", () => {
        expect(
            mask("a$X${{ y }}b ${{ z }}", [
                { start: 3, end: 11 },
                { start: 13, end: 21 },
            ])
        ).toBe("a$X._______b ________");
        expect(mask("x=${{ a\n}}", [{ start: 2, end: 10 }])).toBe("x=________");
    });

    it("is owned by the run scalar and the Script", () => {
        const [root] = h.out(script.id, "CONTAINS");
        expect(h.into(root.id, "SON").map((n) => n.type)).toEqual(["Scalar"]);
        expect(h.all("Diagnostic")).toEqual([]);
    });
});

describe("bash frontend: syntax errors and unsupported shells", () => {
    it("reports a syntax error at its place and adds no AST", () => {
        const { graph: g, h } = steps('      - run: echo ok; echo "unterminated');
        const d = h.one("Diagnostic");
        expect(d).toMatchObject({
            language: "bash",
            name: "SHELL_SYNTAX",
            value: 'reached EOF without closing quote `"`',
        });
        expect(h.props(d)).toEqual({ severity: "error" });
        expect([h.code(d), d.line, d.col]).toEqual(['"', 6, 27]);
        expect(h.props(h.one("Script")).parseError).toBe('reached EOF without closing quote `"`');
        expect(bashAst(g)).toEqual([]);
        expect(h.all("Interpolation")).toEqual([]);
    });

    it("parses POSIX sh with the POSIX grammar and reports bash-isms at their place", () => {
        const { h } = steps("      - shell: sh", "        run: |", "          echo a", "          [[ -n x ]]");
        expect(h.props(h.one("Script"))).toMatchObject({
            dialect: "posix",
            support: "posix",
            shellReason: "sh -e {0}",
        });
        const d = h.one("Diagnostic");
        expect([d.name, d.value, d.line, d.col, h.code(d)]).toEqual([
            "SHELL_SYNTAX",
            "`[[ ]]` tests are a bash/mksh/zsh feature; tried parsing as posix",
            9,
            10,
            "[",
        ]);
    });

    it("classifies each step's effective shell and parses only bash and POSIX sh", () => {
        const { h } = wf([
            "on: push",
            "jobs:",
            "  linux:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - { shell: pwsh, run: echo a }",
            "      - { shell: powershell, run: echo a }",
            "      - { shell: python, run: print(1) }",
            "      - { shell: cmd, run: echo a }",
            "      - { shell: 'node {0}', run: echo a }",
            "      - { shell: 'bash -x {0}', run: echo a }",
            "      - { shell: 'dash {0}', run: echo a }",
            "      - { shell: '/usr/bin/env bash {0}', run: echo a }",
            "      - { shell: '${{ matrix.shell }}', run: echo a }",
            "  windows:",
            "    runs-on: windows-2022",
            "    steps:",
            "      - run: echo a",
            "  grouped:",
            "    runs-on: { group: ci, labels: [Windows, x64] }",
            "    steps:",
            "      - run: echo a",
            "  dynamic:",
            "    runs-on: ${{ matrix.os }}",
            "    defaults: { run: { shell: bash } }",
            "    steps:",
            "      - run: echo a",
            "  unknown:",
            "    runs-on: ${{ matrix.os }}",
            "    steps:",
            "      - run: echo a",
        ]);
        const rows = h.all("Script").map((s) => {
            const p = h.props(s);
            return [p.shell ?? null, p.support, p.dialect ?? null, p.shellReason, h.out(s.id, "CONTAINS").length];
        });
        expect(rows).toEqual([
            ["pwsh", "unsupported", null, "pwsh is not a supported shell", 0],
            ["powershell", "unsupported", null, "powershell is not a supported shell", 0],
            ["python", "unsupported", null, "python is not a supported shell", 0],
            ["cmd", "unsupported", null, "cmd is not a supported shell", 0],
            ["node {0}", "unsupported", null, "custom shell node {0} runs node", 0],
            ["bash -x {0}", "bash", "bash", "custom shell bash -x {0}", 1],
            ["dash {0}", "posix", "posix", "custom shell dash {0}", 1],
            ["/usr/bin/env bash {0}", "bash", "bash", "custom shell /usr/bin/env bash {0}", 1],
            ["${{ matrix.shell }}", "ambiguous", null, "shell is an expression", 0],
            [null, "unsupported", null, "default shell on Windows runners is pwsh", 0],
            [null, "unsupported", null, "default shell on Windows runners is pwsh", 0],
            ["bash", "bash", "bash", "bash --noprofile --norc -eo pipefail {0}", 1],
            [null, "ambiguous", null, "runs-on is an expression: the default shell depends on the OS", 0],
        ]);
        const info = h.all("Diagnostic").filter((d) => d.name === "SHELL_UNSUPPORTED");
        expect(info).toHaveLength(9);
        for (const d of info) expect([d.language, h.props(d).severity]).toEqual(["bash", "info"]);
        expect(info[0].value).toBe("Script not parsed: pwsh is not a supported shell");
    });
});

describe("bash frontend: the phase4 repository", () => {
    const { graph: g, sources } = generate(`${FIXTURES}phase4`);
    const h = helpers(g, sources);
    const file = (path: string) => h.one("File", { layer: "repository", file: path });
    const rootOf = (id: string) => h.out(id, "CONTAINS").find((n) => n.layer === "ast")!;

    it("discovers shell files by extension and by shebang, after the YAML files", () => {
        const repo = h.one("Repository");
        expect(g.out(repo.id, "CONTAINS").map((e) => [e.idx, g.node(e.to).language, g.node(e.to).name])).toEqual([
            [0, "yaml", ".github/actions/setup/action.yml"],
            [1, "yaml", ".github/workflows/build.yml"],
            [2, "bash", "scripts/build.sh"],
            [3, "bash", "scripts/lib/helpers.sh"],
            [4, "bash", "scripts/release"],
            [5, "bash", "tools/zsh-setup"],
        ]);
        expect(h.props(file("scripts/build.sh"))).toEqual({ dialect: "bash", dialectFrom: "extension" });
        expect(h.props(file("scripts/lib/helpers.sh"))).toEqual({
            dialect: "posix",
            dialectFrom: "shebang",
            shell: "sh",
        });
        expect(h.props(file("scripts/release"))).toEqual({ dialect: "bash", dialectFrom: "shebang", shell: "bash" });
        expect(h.props(file("tools/zsh-setup"))).toEqual({ dialectFrom: "shebang", shell: "zsh" });
        expect(h.out(file("tools/zsh-setup").id, "CONTAINS").map((d) => [d.name, d.value, h.code(d)])).toEqual([
            ["SHELL_UNSUPPORTED", "Shell file not parsed: zsh is not bash or POSIX sh", "#!/bin/zsh"],
        ]);
    });

    it("parses each shell file under its File node with exact locations", () => {
        for (const path of ["scripts/build.sh", "scripts/lib/helpers.sh", "scripts/release"]) {
            const root = rootOf(file(path).id);
            expect(root).toMatchObject({ type: "File", layer: "ast", language: "bash", file: path, startOffset: 0 });
            expect(h.into(root.id, "SON")).toEqual([]);
        }
        expect(h.props(rootOf(file("scripts/lib/helpers.sh").id)).dialect).toBe("posix");
        const fn = h.one("FuncDecl", { file: "scripts/build.sh" });
        expect([h.code(fn).split("\n")[0], fn.line, fn.col, fn.endLine]).toEqual(["build() {", 6, 0, 10]);
        const [shebang] = h.all("Comment", { file: "scripts/release" });
        expect([shebang.value, h.code(shebang)]).toEqual(["!/usr/bin/env bash", "#!/usr/bin/env bash"]);
        for (const n of bashAst(g).filter((n) => n.file!.startsWith("scripts/"))) {
            expect(h.props(n).precision, n.id).toBeUndefined();
            // A heredoc body's last Lit ends before the terminator line; its text still starts the range.
            if (n.type === "Lit") expect(h.code(n).startsWith(n.value!), n.id).toBe(true);
        }
    });

    it("links each run expression of the workflows and the composite action", () => {
        expect(
            h.all("Interpolation").map((n) => [n.file, n.line, g.node(h.props(n).expression).value, h.props(n).quoting])
        ).toEqual([
            [".github/workflows/build.yml", 16, "inputs.x", "double"],
            [".github/workflows/build.yml", 20, "inputs.version", "double"],
            [".github/workflows/build.yml", 25, "inputs.version", "heredoc"],
            [".github/workflows/build.yml", 35, "inputs.x", "double"],
            [".github/actions/setup/action.yml", 10, "inputs.name", "double"],
        ]);
        expect(
            h
                .all("Diagnostic")
                .filter((d) => d.language === "bash")
                .map((d) => [d.file, d.line, d.name])
        ).toEqual([
            ["tools/zsh-setup", 1, "SHELL_UNSUPPORTED"],
            [".github/workflows/build.yml", 33, "SHELL_UNSUPPORTED"],
            [".github/actions/setup/action.yml", 14, "SHELL_UNSUPPORTED"],
        ]);
        const composite = h.all("Script", { file: ".github/actions/setup/action.yml" }).map((s) => h.props(s));
        expect(composite.map((p) => [p.shell ?? null, p.support, p.shellReason])).toEqual([
            ["bash", "bash", "bash --noprofile --norc -eo pipefail {0}"],
            [null, "unsupported", "shell is required for run steps in composite actions"],
        ]);
        expect(g.dangling()).toEqual([]);
        for (const n of g.nodes.values())
            if (n.layer === "semantic") expect(g.out(n.id, "DERIVED_FROM")).toHaveLength(1);
    });

    it("decides by path or shebang for given sources, and reports a malformed shell file", () => {
        const { graph: m } = buildGraph(
            [
                { path: "bin/tool", text: "#!/bin/dash\nif true; then echo\n" },
                { path: "ci.yml", text: "a: 1\n" },
            ],
            "mixed"
        );
        const mh = helpers(m, []);
        expect(mh.all("File", { layer: "repository" }).map((f) => [f.name, f.language])).toEqual([
            ["ci.yml", "yaml"],
            ["bin/tool", "bash"],
        ]);
        const d = mh.one("Diagnostic", { name: "SHELL_SYNTAX" });
        expect([d.value, d.line, d.col, d.file]).toEqual(["`if` statement must end with `fi`", 2, 0, "bin/tool"]);
        expect(mh.props(mh.one("File", { name: "bin/tool" }))).toMatchObject({
            dialect: "posix",
            parseError: "`if` statement must end with `fi`",
        });
        expect(bashAst(m)).toEqual([]);
    });

    it("reports nesting deeper than the parser can take, and parses on afterwards", () => {
        const deep = "$(".repeat(5000) + ":" + ")".repeat(5000) + "\n";
        const { graph: d } = buildGraph(
            [
                { path: "a.sh", text: deep },
                { path: "b.sh", text: "echo ok\n" },
            ],
            "deep"
        );
        const dh = helpers(d, []);
        expect(dh.one("Diagnostic")).toMatchObject({
            file: "a.sh",
            name: "SHELL_SYNTAX",
            value: "nesting too deep to parse",
        });
        expect(bashAst(d).filter((n) => n.file === "a.sh")).toEqual([]);
        expect(dh.one("CallExpr", { file: "b.sh" })).toBeTruthy();
    });

    describe("storage", () => {
        const dir = mkdtempSync(join(tmpdir(), "espyal-bash-"));
        afterAll(() => rmSync(dir, { recursive: true, force: true }));

        it("records the shell parser and counts shell scripts", async () => {
            const path = join(dir, "p4.db");
            await GraphDb.write(path, g, sources, {});
            const db = await GraphDb.open(path);
            try {
                const s = await stats(db, path);
                expect(s.meta.shellParser).toBe("sh-syntax 0.8.7");
                expect(s.shell).toEqual({
                    inline: { parsed: 5, parseErrors: 0, unsupported: 2, ambiguous: 0 },
                    files: { parsed: 3, parseErrors: 0, unsupported: 1, ambiguous: 0 },
                    astNodes: bashAst(g).length,
                    interpolations: 5,
                });
            } finally {
                await db.close();
            }
        });
    });
});
