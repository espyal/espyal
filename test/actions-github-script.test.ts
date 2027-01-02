// Phase 7 Stage 3: actions/github-script v9.0.0 scripts parsed and analysed as JavaScript. Locations in the YAML file,
// `${{ }}` sites as Interpolations, the wrapper's parameters, the step's environment and INPUT_ variables, runner
// records (outputs, GITHUB_ENV), the result, isolation between scripts and invocations, and unsupported refs staying
// opaque. Inline fixtures only: nothing is executed.
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/generate.js";
import type { NodeRow } from "../src/schema.js";
import { invariants, tools } from "./js-tools.js";

const GS9 = "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3";
const WF = ".github/workflows/w.yml";

/** A workflow with the given step lines (indented as steps of job `j`), plus other files. */
function build(steps: string[], files: Record<string, string> = {}, head = ["on: push", "jobs:", "  j:"]) {
    const text = [...head, "    runs-on: x", "    steps:", ...steps, ""].join("\n");
    const sources = Object.entries({ [WF]: text, ...files }).map(([path, t]) => ({ path, text: t }));
    const r = buildGraph(sources, "x");
    return { ...r, ...tools(r.graph, sources), text };
}
/** Step lines running `script` (a block scalar) with github-script at `ref`. */
function step(script: string[], o: { id?: string; ref?: string; env?: string[]; with?: string[] } = {}) {
    return [
        `      - ${o.id ? `id: ${o.id}\n        ` : ""}uses: ${o.ref ?? GS9}`,
        ...(o.env ? ["        env:", ...o.env.map((l) => `          ${l}`)] : []),
        "        with:",
        ...(o.with ?? []).map((l) => `          ${l}`),
        "          script: |",
        ...script.map((l) => `            ${l}`),
    ];
}
type B = ReturnType<typeof build>;
const js = (b: B, type: string) => b.h.all(type).filter((n) => n.language === "javascript");
const props = (b: B, n: NodeRow | string) => b.h.props(typeof n === "string" ? b.graph.node(n) : n);
const flowsInto = (b: B, id: string) =>
    b.graph.edges
        .filter((e) => e.rel === "FLOWS_TO" && e.to === id)
        .map((e) => ({ from: e.from, p: JSON.parse(e.props!) }));
const expr = (b: B, value: string, i = 0) => b.h.all("Expression").filter((n) => n.value === value)[i];
const ends = (b: B, o: { from?: string[]; to?: string[] }) => b.f.trace(o).paths.map((p) => p.end.kind);
const endNodes = (b: B, o: { from?: string[]; to?: string[] }) =>
    b.f.trace(o).paths.map((p) => (o.to ? p.nodes[0] : p.nodes.at(-1)!).id);

describe("github-script v9.0.0: parsing and locations (GS1)", () => {
    it("parses a block scalar as an async function body: top-level return and await, exact locations", () => {
        const b = build(step(["const r = await core.getInput('x');", "return r;"], { id: "a" }));
        const [m] = js(b, "Module");
        expect(props(b, m)).toMatchObject({
            format: "github-script",
            embedded: true,
            wrapper: "v9.0.0",
            source: "summary",
            match: "revision",
            certainty: "definite",
        });
        expect(m.file).toBe(WF);
        expect(js(b, "Diagnostic")).toEqual([]);
        // Every row of the script is in the YAML file, at the text it was parsed from.
        for (const n of js(b, "Identifier")) {
            expect(n.file).toBe(WF);
            expect(b.h.code(n)).toBe(n.name);
        }
        expect(b.h.code(b.graph.node(b.ast("AwaitExpression", "await core.getInput('x')")))).toBe(
            "await core.getInput('x')"
        );
        // The Program spans the block's lines: the indentation between them makes it a `span`.
        expect(props(b, js(b, "Program")[0]).precision).toBe("span");
        // No repository File for the script; the scalar holds the Program, the step's Argument contains it.
        expect(b.h.all("File").map((n) => n.name)).toEqual([WF]);
        const program = js(b, "Program")[0].id;
        const arg = b.h.one("Argument", { name: "script" });
        expect(b.h.into(program, "CONTAINS").map((n) => n.id)).toEqual([arg.id]);
        expect(b.h.into(program, "SON").map((n) => n.type)).toEqual(["Scalar"]);
        const ex = b.graph.out(b.h.one("Step", { name: "a" }).id, "EXECUTES");
        expect(ex.map((e) => [e.key, b.graph.node(e.to).id])).toEqual([["script", m.id]]);
        expect(JSON.parse(ex[0].props!)).toMatchObject({ source: "summary", rule: ["GS1", "GS12"] });
        invariants(b.graph);
    });

    it("maps folded and quoted scalars, with the precision a location has", () => {
        const b = build([
            `      - uses: ${GS9}`,
            "        with:",
            "          script: >",
            "            core.info(",
            "            'a')",
            `      - uses: ${GS9}`,
            '        with: { script: "core.info(\\"q\\"); core.debug(1)" }',
        ]);
        expect(js(b, "Module")).toHaveLength(2);
        // Folded: the call's line break became a space (span); names on one line are exact.
        const call = b.ast("CallExpression", "core.info(\n            'a')");
        expect(props(b, call).precision).toBe("span");
        expect(props(b, b.ast("Identifier", "info")).precision).toBeUndefined();
        // Quoted: an escaped quote cannot be located as written (the scalar); unescaped text is exact.
        const lit = js(b, "StringLiteral").find((n) => n.value === "q")!;
        expect(props(b, lit).precision).toBe("scalar");
        expect(b.h.code(b.graph.node(b.ast("NumericLiteral", "1")))).toBe("1");
        invariants(b.graph);
    });

    it("keeps a failure of the parser to the script that causes it", () => {
        const b = build([...step(['import("a", , );']), ...step(["f();"])]);
        expect(js(b, "Diagnostic").map((d) => d.name)).toEqual(["JS_SYNTAX"]);
        expect(js(b, "Module")).toHaveLength(1);
    });

    it("reports a syntax error at its YAML location (recovered: the module stays; fatal: the Argument says why)", () => {
        const b = build([
            ...step(["a b"]),
            `      - uses: ${GS9}`,
            "        with:",
            "          script: |",
            "            return (",
        ]);
        const diags = js(b, "Diagnostic");
        expect(diags.map((d) => d.name)).toEqual(["JS_SYNTAX", "JS_SYNTAX"]);
        expect(diags.every((d) => d.file === WF)).toBe(true);
        expect(diags.map((d) => d.line).sort((x, y) => x! - y!)).toEqual([9, 13]);
        for (const d of diags) expect(b.h.into(d.id, "CONTAINS").map((n) => n.name)).toEqual([WF]);
        expect(js(b, "Module")).toHaveLength(1);
        const args = b.h.all("Argument", { name: "script" });
        expect(args.map((a) => props(b, a).parseError ?? null)).toEqual([null, "Unexpected token"]);
        invariants(b.graph);
    });
});

describe("github-script: ${{ }} sites (GS8, R10)", () => {
    const b = build(
        step(
            [
                'const s = "t: ${{ github.event.issue.title }}";',
                "const n = ${{ github.event.issue.number }};",
                "const t = `r ${{ github.ref }}`;",
                "// ${{ github.sha }}",
                "await github.rest.issues.createComment({ body: s + n + t });",
            ],
            { id: "a" }
        )
    );
    const sites = js(b, "Interpolation").sort((x, y) => props(b, x).index - props(b, y).index);

    it("turns each site into an Interpolation of its placement, at the placeholder's own offsets", () => {
        expect(sites.map((n) => props(b, n).placement)).toEqual(["string", "code", "template", "comment"]);
        expect(sites.map((n) => b.graph.node(b.graph.out(n.id, "DERIVED_FROM")[0].to).type)).toEqual([
            "StringLiteral",
            "Identifier",
            "TemplateElement",
            "CommentLine",
        ]);
        expect(sites.map((n) => b.text.slice(...(props(b, n).placeholder as [number, number])))).toEqual([
            "${{ github.event.issue.title }}",
            "${{ github.event.issue.number }}",
            "${{ github.ref }}",
            "${{ github.sha }}",
        ]);
        for (const [i, n] of sites.entries()) {
            const x = expr(b, ["github.event.issue.title", "github.event.issue.number", "github.ref", "github.sha"][i]);
            expect(flowsInto(b, n.id)).toEqual([
                {
                    from: x.id,
                    p: expect.objectContaining({ kind: "interpolate", via: "INTERPOLATES", channel: "source-text" }),
                },
            ]);
            expect(props(b, n)).toMatchObject({ expression: x.id, source: "summary", rule: ["GS8", "R10"] });
        }
    });

    it("never resolves a placeholder as a variable or global: it refers to its Interpolation", () => {
        const ph = js(b, "Identifier").find((n) => n.name!.startsWith("___"))!;
        const refs = b.graph.out(ph.id, "REFERS_TO");
        expect(refs.map((e) => [e.to, JSON.parse(e.props!).resolution])).toEqual([[sites[1].id, "interpolation"]]);
        expect(b.graph.out(ph.parent ?? "", "READS")).toEqual([]);
        expect(b.graph.edges.filter((e) => e.rel === "READS" && JSON.parse(e.props ?? "{}").access === ph.id)).toEqual(
            []
        );
        expect(js(b, "UnresolvedReference").filter((n) => n.name!.startsWith("_"))).toEqual([]);
        expect(js(b, "Global").filter((n) => n.name!.startsWith("_"))).toEqual([]);
        invariants(b.graph);
    });

    it("ends a forward trace at the source text, and follows the text into the value it lands in", () => {
        const title = expr(b, "github.event.issue.title").id;
        const k = ends(b, { from: [title] });
        expect(k).toContain("source-text");
        expect(k).toContain("unknown-call"); // the API client's request (GS4): an unknown effect
        // A comment's text is no value; a name's and a template's text flow on.
        expect(ends(b, { from: [expr(b, "github.sha").id] })).toEqual(expect.arrayContaining(["source-text"]));
        expect(flowsInto(b, b.graph.out(sites[3].id, "DERIVED_FROM")[0].to)).toEqual([]);
        expect(b.graph.out(sites[3].id, "FLOWS_TO")).toEqual([]);
        expect(b.graph.out(sites[1].id, "FLOWS_TO").map((e) => b.graph.node(e.to).type)).toEqual(["Identifier"]);
        expect(b.graph.out(sites[2].id, "FLOWS_TO").map((e) => b.graph.node(e.to).type)).toEqual(["TemplateLiteral"]);
    });
});

describe("github-script: wrapper parameters (GS2, GS3, GS6, GS7, GS11, GS13)", () => {
    const b = build(
        step(
            [
                "const x = core.getInput('who');",
                "const p = context.payload.pull_request.title;",
                "const { owner } = context.repo;",
                "const rn = context.refName;",
                "const pr = await github.rest.pulls.get({ owner, x });",
                "await exec.exec('make', [p]);",
                "const lib = require('./scripts/lib.js');",
                "const fs = require('fs');",
                "const body = fs.readFileSync('r.json', 'utf8');",
                "const gh = require('@actions/github');",
                "const rel = await import('./scripts/lib.js');",
                "core.info(lib.name + module.id + __dirname + body + pr + gh + rn);",
            ],
            { id: "a", with: ["who: ${{ github.actor }}"] }
        ),
        { "scripts/lib.js": "exports.name = process.env.LIB;\n" }
    );

    it("declares the ten wrapper parameters as variables of the script (never globals or imports)", () => {
        const ws = js(b, "Variable").filter((n) => props(b, n).wrapper);
        expect(ws.map((n) => n.name)).toEqual([
            "require",
            "__original_require__",
            "github",
            "octokit",
            "getOctokit",
            "context",
            "core",
            "exec",
            "glob",
            "io",
        ]);
        for (const w of ws) {
            expect(props(b, w)).toMatchObject({ kind: "param", source: "summary" });
            expect(b.h.into(w.id, "DECLARES").map((n) => [n.type, props(b, n).kind])).toEqual([["Scope", "script"]]);
        }
        expect(js(b, "Global").map((n) => n.name)).not.toContain("core");
    });

    it("binds core, context and exec to the toolkit models; the API client, glob and io stay explicit unknowns", () => {
        // core.getInput('who') reads INPUT_WHO, which the step's `with: who` sets (R3).
        const input = js(b, "EnvironmentEntry").find((n) => n.name === "INPUT_WHO")!;
        const arg = b.h.one("Argument", { name: "who" });
        expect(flowsInto(b, input.id)).toEqual([
            { from: arg.id, p: expect.objectContaining({ via: "INPUT", call: "enter", site: b.h.one("Step").id }) },
        ]);
        // context.payload is GitHub's github.event; context.repo the GITHUB_REPOSITORY entry (GS6).
        const event = b.h.one("ContextProperty", { name: "github.event" });
        expect(b.graph.out(event.id, "FLOWS_TO").length).toBeGreaterThan(0);
        expect(js(b, "EnvironmentEntry").map((n) => n.name)).toContain("GITHUB_REPOSITORY");
        // S2.2: the bundled context has no refName.
        expect(js(b, "EnvironmentEntry").map((n) => n.name)).not.toContain("GITHUB_REF_NAME");
        // exec.exec: a child process (S2.3).
        expect(js(b, "ChildProcess").map((n) => props(b, n).api)).toEqual(["@actions/exec.exec"]);
        // github.rest.*: an ExternalReference of the unmodelled client, an OpaqueCall; its result has no inflow.
        const call = b.ast("CallExpression", "github.rest.pulls.get({ owner, x })");
        const callee = b.graph.out(call, "CALLS").map((e) => b.graph.node(e.to));
        expect(callee.map((n) => [n.type, props(b, n).of, n.name])).toEqual([
            ["ExternalReference", "wrapper", "octokit.rest.pulls.get"],
        ]);
        const opaque = js(b, "OpaqueCall").find((n) => props(b, n).callee === "github.rest.pulls.get")!;
        expect(String(props(b, opaque).reason)).toContain("unknown effect");
        expect(flowsInto(b, call)).toEqual([]);
    });

    it("resolves require: ./ against the workspace (an import whose exports flow back), builtins, and GS11", () => {
        const lib = b.h.one("Module", { file: "scripts/lib.js" });
        const req = b.ast("CallExpression", "require('./scripts/lib.js')");
        expect(b.graph.out(req, "IMPORTS").map((e) => e.to)).toEqual([lib.id]);
        expect(b.graph.out(req, "CALLS").map((e) => [b.graph.node(e.to).name, props(b, e.to).of])).toEqual([
            ["require", "wrapper"],
        ]);
        const exp = b.h.one("Export", { name: "name" });
        expect(b.graph.out(exp.id, "FLOWS_TO").length).toBeGreaterThan(0);
        // The module's export is no longer unimported: the script reads it.
        expect(b.f.boundary(exp.id, "forward").kind).not.toBe("unimported-export");
        const fs = b.ast("CallExpression", "require('fs')");
        expect(b.graph.out(fs, "IMPORTS").map((e) => b.graph.node(e.to).name)).toEqual(["fs"]);
        expect(js(b, "FileRead").map((n) => n.name)).toEqual(["r.json"]);
        const gh = b.ast("CallExpression", "require('@actions/github')");
        const [u] = b.graph.out(gh, "IMPORTS").map((e) => b.graph.node(e.to));
        expect([u.type, props(b, u).reason]).toEqual([
            "UnresolvedReference",
            "@actions/github is ESM-only: require() of it fails in github-script v9 (GS11)",
        ]);
        // A relative import() is not resolved against the workspace (GS17 documents absolute paths only).
        const imp = b.graph.node(b.graph.out(b.ast("ImportExpression", "import('./scripts/lib.js')"), "IMPORTS")[0].to);
        expect([imp.type, props(b, imp).reason]).toEqual([
            "UnresolvedReference",
            "relative import() in a github-script script: only an absolute path is documented (GS17)",
        ]);
    });

    it("leaves module, exports, __dirname and __filename unresolved (GS13)", () => {
        const u = js(b, "UnresolvedReference").filter((n) => ["module", "__dirname"].includes(n.name!));
        expect(u.map((n) => n.name).sort()).toEqual(["__dirname", "module"]);
        for (const n of u) expect(String(props(b, n).reason)).toContain("(GS13)");
        invariants(b.graph);
    });
});

describe("github-script: the step's environment, outputs and GITHUB_ENV (R3, R11, GS7)", () => {
    const b = build([
        ...step(
            ["core.setOutput('sha', process.env.X);", "core.exportVariable('PR', process.env['INPUT_GITHUB-TOKEN']);"],
            {
                id: "a",
                env: ["X: from-a"],
                with: ["github-token: ${{ secrets.T }}", "other: ${{ env.PR }}"],
            }
        ),
        "      - env: { X: from-b }",
        "        run: echo ${{ env.PR }} ${{ steps.a.outputs.sha }}",
        "  k:",
        "    runs-on: x",
        "    steps:",
        "      - run: echo ${{ env.PR }}",
    ]);
    const a = b.h.one("Step", { name: "a" });

    it("gives process.env the step's env: (site: the step), never another step's", () => {
        const x = js(b, "EnvironmentEntry").find((n) => n.name === "X")!;
        const ins = flowsInto(b, x.id);
        expect(ins.map((i) => [b.graph.node(i.from).type, i.p.via, i.p.site])).toEqual([["EnvVar", "SCOPES", a.id]]);
        expect(b.h.code(b.graph.node(ins[0].from))).toContain("from-a");
        expect(ins.some((i) => b.h.code(b.graph.node(i.from)).includes("from-b"))).toBe(false);
        // INPUT_GITHUB-TOKEN: the step's `with: github-token` (R3: hyphen kept).
        const t = js(b, "EnvironmentEntry").find((n) => n.name === "INPUT_GITHUB-TOKEN")!;
        expect(flowsInto(b, t.id).map((i) => b.graph.node(i.from).name)).toEqual(["github-token"]);
    });

    it("makes core.setOutput reach a later steps.<id>.outputs reference", () => {
        const ref = expr(b, "steps.a.outputs.sha");
        const origin = endNodes(b, { to: [ref.id] }).map((id) => b.graph.node(id));
        expect(origin.some((n) => n.type === "EnvVar" && b.h.code(n).includes("from-a"))).toBe(true);
        expect(origin.some((n) => n.type === "EnvVar" && b.h.code(n).includes("from-b"))).toBe(false);
    });

    it("makes core.exportVariable reach the next step's env only (not its own step, not another job)", () => {
        const secret = b.h.one("Secret", { name: "T" }).id;
        const reached = (x: NodeRow) => endNodes(b, { to: [x.id] }).includes(secret);
        const [own, next, other] = b.h.all("Expression").filter((n) => n.value === "env.PR");
        expect(reached(next)).toBe(true);
        expect(reached(own)).toBe(false);
        expect(reached(other)).toBe(false);
        invariants(b.graph);
    });
});

describe("github-script: the result (GS5)", () => {
    const result = (b: B) => js(b, "FileWrite").find((n) => props(b, n).output === "result")!;

    it("encodes the top-level return with JSON.stringify by default (returns in functions are not the result)", () => {
        const b = build([
            ...step(["const f = () => { return 'inner'; };", "if (f()) return 'yes';", "return 'no';"], { id: "a" }),
            "      - run: echo ${{ steps.a.outputs.result }}",
        ]);
        const r = result(b);
        expect(props(b, r)).toMatchObject({ encoding: "json", source: "summary", rule: ["GS5", "R11"] });
        expect(props(b, r).noReturn).toBeUndefined();
        const fallthrough = b.f
            .trace({ to: [expr(b, "steps.a.outputs.result").id] })
            .paths.filter((p) => p.nodes[0].type === "FileWrite");
        expect(fallthrough).toEqual([]);
        const ins = flowsInto(b, r.id).map((i) => [b.graph.node(i.from).value, i.p.kind, i.p.certainty]);
        expect(ins.sort()).toEqual([
            ["no", "transform", "possible"],
            ["yes", "transform", "possible"],
        ]);
        const origins = endNodes(b, { to: [expr(b, "steps.a.outputs.result").id] }).map((id) => b.graph.node(id).value);
        expect(origins).toContain("yes");
        expect(origins).not.toContain("inner");
        invariants(b.graph);
    });

    it("uses String for result-encoding: string, and the constant when the body completes without a return", () => {
        const b = build([
            ...step(["if (context.payload.x) return context.payload.x;"], {
                id: "a",
                with: ["result-encoding: string"],
            }),
            ...step(["core.info('none');"], { id: "b" }),
            ...step(["return 1;"], { id: "c", with: ["result-encoding: ${{ github.event.inputs.e }}"] }),
            "      - run: echo ${{ steps.a.outputs.result }} ${{ steps.b.outputs.result }}",
        ]);
        const [ra, rb, rc] = js(b, "FileWrite")
            .filter((n) => props(b, n).output === "result")
            .sort((x, y) => x.line! - y.line!);
        expect(props(b, ra)).toMatchObject({ encoding: "string", noReturn: "'undefined'" });
        expect(flowsInto(b, ra.id).map((i) => i.p.certainty)).toEqual(["possible"]);
        expect(props(b, rb)).toMatchObject({ encoding: "json", noReturn: "''" });
        expect(flowsInto(b, rb.id)).toEqual([]);
        // A non-static encoding: either (possible).
        expect(props(b, rc).encoding).toEqual(["json", "string"]);
        expect(flowsInto(b, rc.id).map((i) => i.p.certainty)).toEqual(["possible"]);
        // No return reached: the constant is an origin of the step's result (alone for b, beside the return for a).
        const constant = (ref: string) =>
            b.f
                .trace({ to: [expr(b, ref).id] })
                .paths.filter((p) => p.end.kind === "constant" && p.nodes[0].type === "FileWrite")
                .map((p) => p.end.detail);
        expect(constant("steps.b.outputs.result")).toEqual([
            "result of a github-script script whose body can complete without a return: '' (GS5)",
        ]);
        expect(constant("steps.a.outputs.result")).toEqual([
            "result of a github-script script whose body can complete without a return: 'undefined' (GS5)",
        ]);
        const origins = endNodes(b, { to: [expr(b, "steps.a.outputs.result").id] }).map((id) => b.graph.node(id));
        expect(origins.map((n) => n.name)).toContain("github.event");
        const co = b.h
            .all("CallOutput")
            .find((n) => n.name === "result" && b.h.into(n.id, "DECLARES")[0].name === "b")!;
        expect(b.h.into(co.id, "WRITES").map((n) => n.id)).toEqual([rb.id]);
        expect(props(b, co).opaque).toBe(false);
        invariants(b.graph);
    });
});

describe("github-script: isolation (hard negatives)", () => {
    const script = ["core.setOutput('o', process.env.X);", "return module;"];

    it("keeps two scripts of one workflow apart: env reads, outputs, records and returns", () => {
        const b = build([
            ...step(script, { id: "a", env: ["X: from-a"] }),
            ...step(script, { id: "b", env: ["X: from-b"] }),
            "      - run: echo ${{ steps.a.outputs.o }} ${{ steps.b.outputs.o }} ${{ steps.a.outputs.result }}",
        ]);
        const mods = js(b, "Module");
        expect(mods).toHaveLength(2);
        expect(new Set(mods.map((m) => m.file))).toEqual(new Set([WF]));
        const xs = js(b, "EnvironmentEntry").filter((n) => n.name === "X");
        expect(xs).toHaveLength(2);
        for (const x of xs) expect(flowsInto(b, x.id)).toHaveLength(1);
        expect(js(b, "UnresolvedReference").filter((n) => n.name === "module")).toHaveLength(2);
        const from = (ref: string) =>
            endNodes(b, { to: [expr(b, ref).id] })
                .map((id) => b.graph.node(id))
                .filter((n) => n.type === "EnvVar" || n.type === "UnresolvedReference")
                .map((n) => (n.type === "EnvVar" ? b.h.code(n) : n.id));
        const [ua, ub] = js(b, "UnresolvedReference")
            .filter((n) => n.name === "module")
            .sort((x, y) => x.line! - y.line!)
            .map((n) => n.id);
        expect(from("steps.a.outputs.o")).toEqual(["X: from-a"]);
        expect(from("steps.b.outputs.o")).toEqual(["X: from-b"]);
        expect(from("steps.a.outputs.result")).toEqual([ua]);
        expect(from("steps.a.outputs.result")).not.toContain(ub);
        invariants(b.graph);
    });

    it("keeps two invocations of a composite action's script apart", () => {
        const sources = {
            [WF]: [
                "on: push",
                "jobs:",
                "  j:",
                "    runs-on: x",
                "    steps:",
                "      - id: c1",
                "        uses: ./act",
                "        env: { X: from-1 }",
                "      - id: c2",
                "        uses: ./act",
                "        env: { X: from-2 }",
                "      - run: echo ${{ steps.c1.outputs.o }} ${{ steps.c2.outputs.o }}",
                "",
            ].join("\n"),
            "act/action.yml": [
                "name: a",
                "outputs:",
                "  o: { value: '${{ steps.s.outputs.o }}' }",
                "runs:",
                "  using: composite",
                "  steps:",
                "    - id: s",
                `      uses: ${GS9}`,
                "      with:",
                "        script: core.setOutput('o', process.env.X)",
                "",
            ].join("\n"),
        };
        const list = Object.entries(sources).map(([path, text]) => ({ path, text }));
        const r = buildGraph(list, "x");
        const b = { ...r, ...tools(r.graph, list), text: sources[WF] } as B;
        expect(js(b, "Module")).toHaveLength(1);
        expect(b.h.all("ImplicitInput").filter((n) => n.name === "X")).toHaveLength(1);
        const from = (ref: string) =>
            endNodes(b, { to: [expr(b, ref).id] })
                .map((id) => b.graph.node(id))
                .filter((n) => n.type === "EnvVar")
                .map((n) => b.h.code(n));
        expect(from("steps.c1.outputs.o")).toEqual(["X: from-1"]);
        expect(from("steps.c2.outputs.o")).toEqual(["X: from-2"]);
        invariants(b.graph);
    });
});

describe("github-script: versions and determinism (GS-VER, RV1)", () => {
    it("parses @v9 with possible certainty; v7, a short SHA and a branch stay opaque", () => {
        for (const ref of ["actions/github-script@v7", "actions/github-script@3a2844b", "actions/github-script@main"]) {
            const b = build(step(["core.info(process.env.X);"], { ref, env: ["X: 1"] }));
            expect(js(b, "Module")).toEqual([]);
            expect(js(b, "Program")).toEqual([]);
            expect(ends(b, { from: [b.h.one("EnvVar").id] })).toEqual(["action-environment"]);
        }
        const b = build(step(["core.info(process.env.X);"], { ref: "actions/github-script@v9", env: ["X: 1"] }));
        const [m] = js(b, "Module");
        expect(props(b, m)).toMatchObject({ match: "major", certainty: "possible" });
        const [ex] = b.graph.out(b.h.one("Step").id, "EXECUTES");
        expect(JSON.parse(ex.props!)).toMatchObject({ match: "major", certainty: "possible" });
        expect(ends(b, { from: [b.h.one("EnvVar").id] })).not.toContain("action-environment");
    });

    it("builds the same rows every time, without dangling edges", () => {
        const steps = [...step(["return context.payload.a;"], { id: "a" }), ...step(["return 2;"], { id: "b" })];
        const one = build(steps);
        const two = build(steps);
        const rows = (x: B) => [
            [...x.graph.nodes.values()].map((n) => JSON.stringify(n)).sort(),
            x.graph.edges.map((e) => JSON.stringify(e)).sort(),
        ];
        expect(rows(one)).toEqual(rows(two));
        expect(one.graph.dangling()).toEqual([]);
        // Ids are keyed by each script's scalar: the two scripts share none.
        const ids = (i: number) =>
            new Set(
                [...one.graph.nodes.values()]
                    .filter((n) => n.language === "javascript" && n.layer === "ast" && n.line! > 9 === (i === 1))
                    .map((n) => n.id)
            );
        expect([...ids(0)].filter((id) => ids(1).has(id))).toEqual([]);
    });
});
