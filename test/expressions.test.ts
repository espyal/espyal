import { describe, expect, it } from "vitest";
import { SCHEMA_SOURCE } from "../src/gha/schema.js";
import { single } from "./helpers.js";

const EXPR = "github-actions-expression";
const wf = (body: string) => single(body, ".github/workflows/w.yml");

describe("GitHub Actions expression frontend", () => {
    it("uses GitHub's own parser and schema, at a pinned version", () => {
        expect(SCHEMA_SOURCE).toBe("@actions/workflow-parser 0.3.62");
    });

    it("represents an explicit expression: scalar -> Expression -> native AST", () => {
        const { graph: g, h } = wf(
            "on: push\njobs:\n  j:\n    steps:\n      - run: echo ${{ github.event.issue.title }}\n"
        );
        const x = h.one("Expression");
        expect(x).toMatchObject({ value: "github.event.issue.title", layer: "semantic" });
        expect(h.props(x)).toMatchObject({
            form: "explicit",
            precision: "exact",
            field: "string-steps-context",
            path: "jobs.j.steps[0].run",
            embedded: true,
            raw: "${{ github.event.issue.title }}",
        });
        expect(h.code(x)).toBe("${{ github.event.issue.title }}");
        const scalar = h.out(x.id, "DERIVED_FROM")[0];
        expect(scalar.type).toBe("Scalar");
        const [root] = h.out(x.id, "CONTAINS");
        expect(root).toMatchObject({ type: "IndexAccess", language: EXPR, layer: "ast", file: x.file });
        // The YAML scalar's AST continues into the expression's (and, for a run: script, into the shell's; Phase 4).
        expect(g.out(scalar.id, "SON").map((e) => [e.to, e.key, e.idx])).toEqual([
            [root.id, "expression", 0],
            [h.out(h.into(x.id, "HAS_EXPRESSION")[0].id, "CONTAINS")[0].id, "script", -1],
        ]);
        // Owned by the Script it is embedded in.
        expect(h.into(x.id, "HAS_EXPRESSION").map((n) => n.type)).toEqual(["Script"]);
        expect(h.code(root)).toBe("github.event.issue.title");
        expect(h.code(h.one("ContextAccess"))).toBe("github");
    });

    it("locates what follows a line break, inside and outside a string", () => {
        const { graph: g, h } = wf(
            "on: push\njobs:\n  j:\n    steps:\n      - run: |\n          echo ${{ contains('[\n            1]', inputs.a)\n            && inputs.b }}\n"
        );
        expect(h.all("Expression")).toHaveLength(1);
        expect(h.all("IndexAccess").map((n) => h.code(n))).toEqual(["inputs.a", "inputs.b"]);
        for (const n of g.nodes.values())
            for (const k of ["startOffset", "endOffset", "line", "col", "endLine", "endCol"] as const)
                expect(n[k] === null || Number.isSafeInteger(n[k]), `${n.type} ${k} ${n[k]}`).toBe(true);
    });

    it("treats if: fields as implicit expressions", () => {
        const { h } = wf(
            "on: push\njobs:\n  j:\n    if: github.ref == 'refs/heads/main'\n    steps:\n      - if: ${{ success() }}\n        run: x\n"
        );
        const [implicit, explicit] = h.all("Expression");
        expect([implicit.value, h.props(implicit).form, h.props(implicit).field]).toEqual([
            "github.ref == 'refs/heads/main'",
            "implicit",
            "job-if",
        ]);
        expect(h.code(implicit)).toBe("github.ref == 'refs/heads/main'");
        expect([explicit.value, h.props(explicit).form, h.props(explicit).embedded]).toEqual([
            "success()",
            "explicit",
            undefined,
        ]);
        expect(h.into(implicit.id, "HAS_EXPRESSION")[0].type).toBe("Condition");
        // No `if:` value is ever treated as plain text, and a non-if field never is implicit.
        expect(wf("on: push\njobs:\n  j:\n    steps:\n      - run: github.ref\n").h.all("Expression")).toEqual([]);
    });

    it("finds several expressions in one scalar, in order, with the literal text kept in the scalar", () => {
        const { graph: g, h } = wf(
            'on: push\njobs:\n  j:\n    steps:\n      - run: "a ${{ github.a }}-${{ github.b }} z"\n'
        );
        const owner = h.one("Script");
        const xs = g.out(owner.id, "HAS_EXPRESSION");
        expect(xs.map((e) => [g.node(e.to).value, e.idx])).toEqual([
            ["github.a", 0],
            ["github.b", 1],
        ]);
        expect(xs.map((e) => h.code(g.node(e.to)))).toEqual(["${{ github.a }}", "${{ github.b }}"]);
        expect(h.one("Scalar", { value: "a ${{ github.a }}-${{ github.b }} z" })).toBeTruthy();
        // GitHub's scanner: `}}` inside a string literal does not close the expression.
        const s = wf("on: push\njobs:\n  j:\n    steps:\n      - run: \"${{ format('}}{0}', github.c) }}\"\n").h;
        expect(s.one("Expression").value).toBe("format('}}{0}', github.c)");
    });

    it("keeps the native AST: member, index, star, function, logical, unary, grouping and literals", () => {
        const { graph: g, h } = wf(
            "on: push\njobs:\n  j:\n    steps:\n      - if: \"!(contains(github.event.issue.labels.*.name, 'bug') || steps['x'].outputs[matrix.k] == null) && 1.5 != true\"\n        run: x\n"
        );
        const tree = (id: string, depth = 0): string[] => {
            const n = g.node(id);
            const label = `${"  ".repeat(depth)}${n.type}${n.name ? ` ${n.name}` : ""}${n.type === "Literal" ? ` ${h.props(n).kind}:${n.value}` : ""}${n.type === "IndexAccess" ? ` ${h.props(n).syntax}` : ""}`;
            return [label, ...g.out(id, "SON").flatMap((e) => tree(e.to, depth + 1))];
        };
        const [root] = h.out(h.one("Expression").id, "CONTAINS");
        expect(tree(root.id)).toEqual([
            "Logical &&",
            "  Unary !",
            "    Grouping",
            "      Logical ||",
            "        FunctionCall contains",
            "          IndexAccess dot",
            "            IndexAccess star",
            "              IndexAccess dot",
            "                IndexAccess dot",
            "                  IndexAccess dot",
            "                    ContextAccess github",
            "                    Literal string:event",
            "                  Literal string:issue",
            "                Literal string:labels",
            "              Star",
            "            Literal string:name",
            "          Literal string:bug",
            "        Binary ==",
            "          IndexAccess bracket",
            "            IndexAccess dot",
            "              IndexAccess bracket",
            "                ContextAccess steps",
            "                Literal string:x",
            "              Literal string:outputs",
            "            IndexAccess dot",
            "              ContextAccess matrix",
            "              Literal string:k",
            "          Literal null:null",
            "  Binary !=",
            "    Literal number:1.5",
            "    Literal boolean:true",
        ]);
        const code = (type: string, name?: string) =>
            h
                .all(type)
                .map((n) => h.code(n))
                .filter((c) => !name || c.includes(name));
        expect(code("Grouping")).toEqual([
            "(contains(github.event.issue.labels.*.name, 'bug') || steps['x'].outputs[matrix.k] == null)",
        ]);
        expect(code("FunctionCall")).toEqual(["contains(github.event.issue.labels.*.name, 'bug')"]);
        expect(code("Star")).toEqual(["*"]);
        expect(code("IndexAccess", "steps")[0]).toBe("steps['x'].outputs[matrix.k]");
        // SON order is the AST's child order.
        expect(g.out(h.one("Binary", { name: "!=" }).id, "SON").map((e) => e.key)).toEqual(["left", "right"]);
    });

    it("maps multi-line expressions in block scalars to their source span", () => {
        const text =
            "on: push\njobs:\n  j:\n    steps:\n      - if: |\n          github.event_name == 'push' &&\n            github.actor != 'bot'\n        run: x\n      - if: >-\n          github.a &&\n          github.b\n        run: y\n";
        const { h } = wf(text);
        const [literal, folded] = h.all("Expression");
        expect(literal.value).toBe("github.event_name == 'push' &&\n  github.actor != 'bot'");
        expect(h.props(literal).precision).toBe("span");
        expect(h.code(literal)).toBe("github.event_name == 'push' &&\n            github.actor != 'bot'");
        expect([literal.line, literal.endLine]).toEqual([6, 7]);
        // Each AST node still maps exactly onto its own source text.
        expect(h.all("ContextAccess").map((n) => [h.code(n), n.line])).toEqual([
            ["github", 6],
            ["github", 7],
            ["github", 10],
            ["github", 11],
        ]);
        expect(folded.value).toBe("github.a && github.b");
        expect(h.props(folded).precision).toBe("span");
        expect(h.code(folded)).toBe("github.a &&\n          github.b");
    });

    it("finds expressions in the decoded value, and says when its location is only the scalar's", () => {
        const { h } = wf(
            'on: push\njobs:\n  j:\n    steps:\n      - run: "a\\tb ${{ github.x }}"\n      - run: "\\u0024{{ github.y }}"\n'
        );
        const [x, y] = h.all("Expression");
        expect([x.value, h.props(x).precision, h.code(x)]).toEqual(["github.x", "exact", "${{ github.x }}"]);
        // `\u0024` decodes to `$`: GitHub sees an expression the raw text does not show. No exact location exists.
        expect([y.value, h.props(y).precision, h.props(y).raw]).toEqual(["github.y", "scalar", undefined]);
        const scalar = h.out(y.id, "DERIVED_FROM")[0];
        expect([y.startOffset, y.endOffset]).toEqual([scalar.startOffset, scalar.endOffset]);
        for (const n of h.all("ContextAccess").filter((n) => n.line === y.line))
            expect([n.startOffset, n.endOffset]).toEqual([scalar.startOffset, scalar.endOffset]);
    });

    it("reports invalid expressions as diagnostics and keeps the expression", () => {
        const { graph: g, h } = wf(
            [
                "on:",
                "  push:",
                "    branches: ['${{ github.ref }}']",
                "jobs:",
                "  j:",
                "    if: hashFiles('x') == ''",
                "    steps:",
                "      - run: echo ${{ github. }}",
                "      - run: echo ${{ }}",
                "      - run: echo ${{ nope() }}",
                "      - run: echo ${{ github.x",
                "",
            ].join("\n")
        );
        const diags = h.all("Diagnostic").map((d) => [d.language, d.name, d.line]);
        expect(diags).toEqual([
            [EXPR, "EXPRESSION_NOT_ALLOWED", 3],
            [EXPR, "FUNCTION_NOT_AVAILABLE", 6],
            [EXPR, "EXPRESSION_SYNTAX", 8],
            [EXPR, "EXPRESSION_SYNTAX", 9],
            [EXPR, "EXPRESSION_SYNTAX", 10],
            [EXPR, "EXPRESSION_NOT_CLOSED", 11],
        ]);
        const xs = h.all("Expression");
        expect(xs).toHaveLength(6);
        const err = (i: number) => h.props(xs[i]).error ?? null;
        expect(err(2)).toBe("Unexpected symbol: 'EOF'");
        expect(err(3)).toBe("An expression was expected");
        expect(err(4)).toBe("Unrecognized function: 'nope'");
        expect(h.props(xs[5]).form).toBe("unclosed");
        // A syntax error leaves no AST; a misplaced expression keeps its AST, and its references are invalid.
        expect(h.out(xs[2].id, "CONTAINS")).toEqual([]);
        const misplaced = h.out(xs[0].id, "CONTAINS")[0];
        expect(misplaced.type).toBe("IndexAccess");
        expect(g.out(misplaced.id, "REFERS_TO").map((e) => JSON.parse(e.props!).resolution)).toEqual(["invalid"]);
        // The diagnostic is located at the error, inside the expression.
        const d = h.all("Diagnostic").find((d) => d.name === "EXPRESSION_SYNTAX")!;
        expect(d.startOffset!).toBeGreaterThan(xs[2].startOffset!);
        expect(d.endOffset!).toBeLessThan(xs[2].endOffset!);
    });
});
