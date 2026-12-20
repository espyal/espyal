// Phase 6, Stage 7: JavaScript programs and the runner layer. File operations and runner-file appends of modules run by
// Bash commands (`node f.js`, inside shell files too) and by JavaScript actions (also inside composite actions), in
// execution order with the step's Bash operations, per invocation site, with the working directory of the invocation;
// environment exports to later steps (not the same step, not other jobs); one runner resource per path whatever the
// language; modules nothing runs get no runner state. Exact paths through the context-sensitive trace. Fixtures are
// inert (parsed, never executed).
import { describe, expect, it } from "vitest";
import { buildGraph, generate } from "../src/generate.js";
import { FlowGraph } from "../src/flow.js";
import type { Graph } from "../src/graph.js";
import { FIXTURES, helpers } from "./helpers.js";
import { invariants } from "./js-tools.js";

function fixture(name: string) {
    const r = generate(`${FIXTURES}phase6-actions/${name}`);
    const g = r.graph;
    const h = helpers(g, r.sources);
    const f = FlowGraph.fromGraph(g);
    /** The `i`-th node of `type` in `file` whose source text is `code`. */
    const at = (type: string, file: string, code: string, i = 0) => {
        const n = h.all(type, { file }).filter((x) => h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file}`);
        return n.id;
    };
    const path = (a: string, b: string) => f.trace({ from: [a], to: [b] }).paths[0] ?? null;
    /** Nodes of a path as `Type(name|code) [call-string length]`. */
    const steps = (p: ReturnType<typeof path>) =>
        p &&
        p.nodes.map((n) => {
            const x = g.node(n.id);
            const label = x.layer === "ast" && x.language === "javascript" ? h.code(x) : (x.name ?? "");
            return `${x.type}(${label.replace(/\s+/g, " ")}) ${n.context.length}`;
        });
    const via = (p: ReturnType<typeof path>) => p && p.edges.map((e) => `${e.via}${e.call ? `/${e.call}` : ""}`);
    return { r, g, h, f, at, path, steps, via };
}
const resources = (g: Graph, name: string) =>
    [...g.nodes.values()].filter((n) => n.type === "RunnerResource" && n.name === name);
const versionsOf = (g: Graph, res: string) => g.out(res, "DECLARES").map((e) => g.node(e.to));

describe("chain: Bash and JavaScript in one job", () => {
    const x = fixture("chain");
    const { g, h, at, path, steps, via } = x;
    const WF = ".github/workflows/chain.yml";
    const title = h.one("EnvVar", { name: "TITLE" }).id;
    const cmd = (code: string, i = 0) => at("ShellCommand", WF, code, i);
    const job = (name: string) => h.one("Job", { name }).id;

    it("YAML environment value -> Bash argument -> JavaScript process argument (scenario 2)", () => {
        const p = path(title, at("Identifier", "scripts/args.js", "title", 1))!;
        expect(steps(p)).toEqual([
            "EnvVar(TITLE) 0",
            "EnvironmentEntry(TITLE) 0",
            "ParamExp(TITLE) 0",
            "DblQuoted() 0",
            "Word() 0",
            "ProcessArgument(argv[2]) 1",
            "MemberExpression(process.argv[2]) 1",
            "VariableDeclarator(title = process.argv[2]) 1",
            "Identifier(title) 1",
        ]);
        expect(p.edges[4]).toMatchObject({
            via: "ARGUMENT",
            call: "enter",
            site: cmd('node scripts/args.js "$TITLE"'),
        });
        expect(p.certainty).toBe("definite");
    });

    it("Bash file write -> JavaScript file read in a later step of the job, on into its step output (scenario 3)", () => {
        const p = path(title, h.one("CallOutput", { name: "data" }).id)!;
        expect(steps(p)).toEqual([
            "EnvVar(TITLE) 0",
            "EnvironmentEntry(TITLE) 0",
            "ParamExp(TITLE) 0",
            "DblQuoted() 0",
            "Word() 0",
            "StandardStream(stdout) 0",
            "FileWrite() 0",
            "ResourceVersion(data.txt) 0",
            "FileRead(data.txt) 1",
            'CallExpression(fs.readFileSync("data.txt", "utf8")) 1',
            'VariableDeclarator(data = fs.readFileSync("data.txt", "utf8")) 1',
            "Identifier(data) 1",
            "CallOutput(data) 0",
        ]);
        expect(via(p)).toEqual([
            "SCOPES",
            "INHERITS",
            "SON",
            "SON",
            "ARGUMENT",
            "STDOUT",
            "FILE",
            "FILE/enter",
            "MODEL",
            "DECLARE",
            "REACHES",
            "RECORD/exit",
        ]);
        const read = cmd("node scripts/read.js");
        expect(p.edges.filter((e) => e.call).map((e) => e.site)).toEqual([read, read]);
        expect(p.certainty).toBe("definite");
        // Hard negative: the same module run in job `other` reads that job's file system (the initial file only).
        const fr = h.one("FileRead", { name: "data.txt" }).id;
        const into = g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.to === fr && g.node(e.from).type === "ResourceVersion")
            .map((e) => [JSON.parse(e.props!).site, h.props(g.node(e.from)).content]);
        expect(into.sort()).toEqual(
            [
                [read, "known"],
                [cmd("node scripts/read.js", 1), "initial"],
            ].sort()
        );
    });

    it("JavaScript file write -> later Bash file read; never in another job (scenario 4)", () => {
        const [mine, other] = h.all("FileRead", { file: WF }).filter((n) => h.code(n) === "out.txt");
        const p = path(title, mine.id)!;
        expect(steps(p)).toEqual([
            "EnvVar(TITLE) 0",
            "EnvironmentEntry(TITLE) 0",
            "EnvironmentEntry(TITLE) 1",
            "MemberExpression(process.env.TITLE) 1",
            "FileWrite(out.txt) 1",
            "ResourceVersion(out.txt) 0",
            "FileRead() 0",
        ]);
        expect(via(p)).toEqual(["SCOPES", "INHERITS/enter", "ENV", "ARGUMENT", "FILE/exit", "FILE"]);
        // Hard negative: job `other` has its own file system (Q9); its read sees only the initial (absent) file.
        expect(path(title, other.id)).toBeNull();
        expect(g.out(other.id, "READS").map((e) => h.props(g.node(e.to)).content)).toEqual(["initial"]);
    });

    it("gives a JavaScript read the same runner origins as a Bash read (initial file, unknown path)", () => {
        const [readme, unknown] = h.all("FileRead", { file: "scripts/initial.js" });
        const origin = (id: string) => x.f.trace({ to: [id] }).paths.map((p) => p.end.kind);
        expect(origin(readme.id)).toEqual(["initial-file", "constant"]);
        const v = g.out(readme.id, "READS").map((e) => h.props(g.node(e.to)));
        expect(v).toEqual([
            expect.objectContaining({ content: "initial", snapshot: h.one("File", { name: "README.md" }).id }),
        ]);
        expect(origin(unknown.id)).toEqual(["file-state", "caller"]);
        expect(h.props(g.node(g.out(unknown.id, "READS")[0].to)).reason).toBe(
            "path not static: any file of the job's file system"
        );
    });

    it("orders JavaScript appends at their command's place among the step's Bash appends (one parse per step, B2)", () => {
        const order = h.one("Step", { name: "order" }).id;
        const outs = Object.fromEntries(g.out(order, "DECLARES").map((e) => [g.node(e.to).name, e.to] as const));
        expect(Object.keys(outs).sort()).toEqual(["a", "b", "c", "multi"]);
        // `multi<<EOF` (Bash), its value line (JavaScript), `EOF` (Bash): one heredoc record, value from the JS process.
        const writers = g.edges
            .filter((e) => e.rel === "WRITES" && e.to === outs.multi && g.node(e.from).type === "FileWrite")
            .map((e) => g.node(e.from).file);
        expect(writers).toEqual([WF, "scripts/body.js", WF]);
        const p = path(title, outs.multi)!;
        expect(steps(p)).toEqual([
            "EnvVar(TITLE) 0",
            "EnvironmentEntry(TITLE) 0",
            "EnvironmentEntry(TITLE) 1",
            "MemberExpression(process.env.TITLE) 1",
            "CallOutput(multi) 0",
        ]);
        expect(p.edges.at(-1)).toMatchObject({
            via: "RECORD",
            call: "exit",
            site: cmd("node scripts/body.js"),
            certainty: "definite",
        });
        // `b=…` from part.js between `a=1` and `c=3`; dynamic text follows it in the file (body.js): possible (Phase 5).
        expect(path(title, outs.b)!.edges.at(-1)).toMatchObject({
            site: cmd("node scripts/part.js"),
            certainty: "possible",
        });
        // And on to the later reference.
        expect(path(title, at("IndexAccess", WF, "steps.order.outputs.multi"))).not.toBeNull();
    });

    it("tags every operation of a shared module with its own invoking command (two jobs, two versions)", () => {
        const fw = h.one("FileWrite", { file: "scripts/write.js" }).id;
        const out = g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.from === fw && g.node(e.to).type === "ResourceVersion")
            .map((e) => [h.props(g.node(h.props(g.node(e.to)).resource as string)).scope, JSON.parse(e.props!).site]);
        expect(out.sort()).toEqual(
            [
                [job("chain"), cmd("node scripts/write.js", 0)],
                [job("legs"), cmd("node scripts/write.js", 1)],
            ].sort()
        );
    });

    it("resolves a relative path against the command's directory (`cd sub && node w.js` writes sub/rel.txt)", () => {
        const [res] = resources(g, "sub/rel.txt");
        expect(h.props(res)).toEqual({ kind: "file", scope: job("chain"), base: "workspace" });
        const [sub, root] = h.all("FileRead", { file: WF }).filter((n) => /rel\.txt$/.test(h.code(n)));
        expect([h.code(sub), h.code(root)]).toEqual(["sub/rel.txt", "rel.txt"]);
        const p = path(title, sub.id)!;
        expect(steps(p)!.slice(-3)).toEqual(["FileWrite(rel.txt) 1", "ResourceVersion(sub/rel.txt) 0", "FileRead() 0"]);
        // `node w.js` runs only if `cd sub` succeeds.
        expect(p.certainty).toBe("possible");
        // Hard negative: the root rel.txt is another file.
        expect(path(title, root.id)).toBeNull();
    });

    it("keeps one resource per path across languages and nested invocations (inline bash -> shell file -> node)", () => {
        const [res] = resources(g, "nested.txt");
        expect(resources(g, "nested.txt")).toHaveLength(1);
        const writers = g.edges
            .filter((e) => e.rel === "WRITES" && versionsOf(g, res.id).some((v) => v.id === e.to))
            .map((e) => g.node(e.from).file);
        expect(writers).toEqual(["scripts/nested.js", WF]);
        const js = g.edges.find(
            (e) => e.rel === "FLOWS_TO" && e.from === h.one("FileWrite", { file: "scripts/nested.js" }).id
        )!;
        expect(JSON.parse(js.props!)).toMatchObject({
            via: "FILE",
            call: "exit",
            sites: [cmd("./scripts/run.sh"), at("ShellCommand", "scripts/run.sh", "node scripts/nested.js")],
        });
        const read = h.all("FileRead", { file: WF }).find((n) => h.code(n) === "nested.txt")!;
        expect(steps(path(title, read.id))).toEqual([
            "EnvVar(TITLE) 0",
            "EnvironmentEntry(TITLE) 0",
            "EnvironmentEntry(TITLE) 1",
            "EnvironmentEntry(TITLE) 2",
            "MemberExpression(process.env.TITLE) 2",
            "FileWrite(nested.txt) 2",
            "ResourceVersion(nested.txt) 0",
            "ResourceVersion(nested.txt) 0",
            "FileRead() 0",
        ]);
    });

    it("binds a JavaScript action inside a composite action: inputs, caller env, output, files", () => {
        const wrap = h.one("Step", { name: "wrap" }).id;
        const inner = h.one("Step", { name: "inner" }).id;
        const login = h.one("ContextProperty", { name: "github.event.issue.user.login" }).id;
        const ref = at("IndexAccess", WF, "steps.wrap.outputs.w");
        const p = path(login, ref)!;
        expect(steps(p)).toEqual([
            "ContextProperty(github.event.issue.user.login) 0",
            "IndexAccess() 0",
            "Expression() 0",
            "Argument(v) 0",
            "Input(v) 1",
            "IndexAccess() 1",
            "Expression() 1",
            "Argument(v) 1",
            "Input(v) 2",
            "EnvironmentEntry(INPUT_V) 2",
            'CallExpression(getInput("v")) 2',
            'VariableDeclarator(v = getInput("v")) 2',
            "Identifier(v) 2",
            "TemplateLiteral(`${v}:${process.env.CALLER_ENV}`) 2",
            "CallOutput(w) 1",
            "IndexAccess() 1",
            "Expression() 1",
            "Output(w) 1",
            "CallOutput(w) 0",
            "IndexAccess() 0",
        ]);
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.site])).toEqual([
            ["enter", wrap],
            ["enter", inner],
            ["exit", inner],
            ["exit", wrap],
        ]);
        // The caller step's env reaches the inner process through the composite's implicit env input (Q4, J3).
        const body = h.one("ContextProperty", { name: "github.event.issue.body" }).id;
        expect(steps(path(body, ref))!.slice(3, 7)).toEqual([
            "EnvVar(CALLER_ENV) 0",
            "ImplicitInput(CALLER_ENV) 1",
            "EnvironmentEntry(CALLER_ENV) 2",
            "MemberExpression(process.env.CALLER_ENV) 2",
        ]);
        // Its file write is the job's wrapped.txt, at the calling step (chain: calling step, inner step).
        const [res] = resources(g, "wrapped.txt").filter((n) => h.props(n).scope === job("chain"));
        const w = g.edges.find(
            (e) => e.rel === "FLOWS_TO" && e.from === h.one("FileWrite", { name: "wrapped.txt" }).id
        )!;
        expect(JSON.parse(w.props!)).toMatchObject({ call: "exit", site: inner, sites: [wrap, inner] });
        expect(h.props(g.node(w.to)).resource).toBe(res.id);
        const [read, other] = h.all("FileRead", { file: WF }).filter((n) => h.code(n) === "wrapped.txt");
        expect(path(login, read.id)).not.toBeNull();
        expect(path(login, other.id)).toBeNull();
    });

    it("marks resources of a matrix job, whose one scope stands for every leg (Q11)", () => {
        const [legs] = resources(g, "out.txt").filter((n) => h.props(n).scope === job("legs"));
        const [chain] = resources(g, "out.txt").filter((n) => h.props(n).scope === job("chain"));
        expect(h.props(legs)).toEqual({ kind: "file", scope: job("legs"), base: "workspace", matrix: true });
        expect(h.props(chain).matrix).toBeUndefined();
    });

    it("is deterministic and satisfies the invariants", () => {
        const again = generate(`${FIXTURES}phase6-actions/chain`).graph;
        expect(JSON.stringify(again.edges)).toBe(JSON.stringify(g.edges));
        expect(JSON.stringify([...again.nodes.values()])).toBe(JSON.stringify([...g.nodes.values()]));
        invariants(g);
    });
});

describe("JavaScript environment exports -> later steps (scenario 5)", () => {
    const x = fixture("env");
    const { g, h, at, path, steps } = x;
    const WF = ".github/workflows/env.yml";
    const titleOf = h.one("ContextProperty", { name: "github.event.issue.title" }).id;
    const bodyOf = h.one("ContextProperty", { name: "github.event.issue.body" }).id;

    it("carries core.exportVariable and an appendFileSync(GITHUB_ENV) record to the next step, not another job", () => {
        const [toolkit, otherToolkit] = h.all("ParamExp", { file: WF }).filter((n) => n.name === "TOOLKIT");
        const [raw, otherRaw] = h.all("ParamExp", { file: WF }).filter((n) => n.name === "RAW");
        const head = [
            "ContextProperty(github.event.issue.title) 0",
            "IndexAccess() 0",
            "Expression() 0",
            "EnvVar(SOURCE) 0",
            "EnvironmentEntry(SOURCE) 1",
            "MemberExpression(process.env.SOURCE) 1",
        ];
        expect(steps(path(titleOf, toolkit.id))).toEqual([
            ...head,
            "ResourceVersion(TOOLKIT) 0",
            "ParamExp(TOOLKIT) 0",
        ]);
        expect(steps(path(titleOf, raw.id))).toEqual([...head, "ResourceVersion(RAW) 0", "ParamExp(RAW) 0"]);
        const exportCall = h
            .all("FileWrite", { file: ".github/actions/exporter/index.js" })
            .find((n) => h.props(n).api === "@actions/core.exportVariable")!;
        const tv = g.out(exportCall.id, "WRITES");
        expect(
            tv.map((e) => [g.node(e.to).name, h.props(g.node(e.to)).format, h.props(g.node(e.to)).certainty])
        ).toEqual([
            // possible: the later RAW=${SOURCE} line may hold any record (Phase 5: dynamic text after it)
            ["TOOLKIT", "heredoc", "possible"],
        ]);
        // Hard negatives: another job's process never sees them (Q12/Q9: separate runner).
        expect(path(titleOf, otherToolkit.id)).toBeNull();
        expect(path(titleOf, otherRaw.id)).toBeNull();
    });

    it("applies a node process's GITHUB_ENV record from the next step on, not to its own step's later Bash (Q2)", () => {
        const [same, next] = h.all("ParamExp", { file: WF }).filter((n) => n.name === "NODE_RAW");
        expect(path(bodyOf, same.id)).toBeNull();
        expect(steps(path(bodyOf, next.id))).toEqual([
            "ContextProperty(github.event.issue.body) 0",
            "IndexAccess() 0",
            "Expression() 0",
            "EnvVar(SOURCE) 0",
            "EnvironmentEntry(SOURCE) 0",
            "EnvironmentEntry(SOURCE) 1",
            "MemberExpression(process.env.SOURCE) 1",
            "ResourceVersion(NODE_RAW) 0",
            "ParamExp(NODE_RAW) 0",
        ]);
        void at;
    });

    it("satisfies the invariants", () => invariants(g));
});

describe("modules without an invoker, and pilot-shaped cases", () => {
    const build = (files: Record<string, string>) => {
        const sources = Object.entries(files).map(([p, text]) => ({ path: p, text }));
        const b = buildGraph(sources, "x");
        return { ...b, h: helpers(b.graph, sources), f: FlowGraph.fromGraph(b.graph) };
    };

    it("gives a module nothing runs (only required by github-script inline code) no runner state", () => {
        const b = build({
            ".github/workflows/w.yml": [
                "on: push",
                "jobs:",
                "  j:",
                "    runs-on: x",
                "    steps:",
                "      - uses: actions/github-script@v7",
                "        with:",
                "          script: require('./lib/helper.js')",
                "      - run: cat lib.txt",
                "",
            ].join("\n"),
            "lib/helper.js":
                'const fs = require("fs");\nfs.writeFileSync("lib.txt", "x");\nmodule.exports = fs.readFileSync("in.txt", "utf8");\n',
        });
        const fw = b.h.one("FileWrite", { file: "lib/helper.js" });
        const fr = b.h.one("FileRead", { file: "lib/helper.js" });
        expect(b.graph.out(fw.id, "WRITES")).toEqual([]);
        expect(b.graph.out(fr.id, "READS")).toEqual([]);
        expect(b.h.all("RunnerResource").filter((n) => n.name === "in.txt")).toEqual([]);
        // The workflow's own read of lib.txt sees only the initial (absent) file.
        const [lib] = b.h.all("RunnerResource").filter((n) => n.name === "lib.txt");
        expect(b.graph.out(lib.id, "DECLARES").map((e) => b.h.props(b.graph.node(e.to)).content)).toEqual(["initial"]);
        // No runner origin either: backward, the content comes from the read file (I2); the trace also follows the
        // path literal (a selector).
        expect(b.f.trace({ to: [fr.id] }).paths.map((p) => p.end.kind)).toEqual(["file-content", "constant"]);
        invariants(b.graph);
    });

    it("runs no runner operations for interpreters Stage 5 does not bind (bun), only for node", () => {
        const b = build({
            ".github/workflows/w.yml": "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - run: bun f.js\n",
            "f.js": "require('fs').writeFileSync('x.txt', 'x');\n",
        });
        expect(b.graph.out(b.h.one("FileWrite", { file: "f.js" }).id, "WRITES")).toEqual([]);
        expect(b.h.all("RunnerResource")).toEqual([]);
    });

    it("records `node script.mjs` appending to GITHUB_OUTPUT into that step's output (HIS-AUTH02-002 shape)", () => {
        const b = build({
            ".github/workflows/w.yml": [
                "on: issue_comment",
                "jobs:",
                "  j:",
                "    runs-on: x",
                "    steps:",
                "      - id: release_notes",
                "        run: node .github/scripts/release_notes.mjs",
                "      - run: gh pr edit --body-file ${{ steps.release_notes.outputs.release_notes_path }}",
                "",
            ].join("\n"),
            ".github/scripts/release_notes.mjs": [
                "import fs from 'node:fs';",
                "const path = 'release_notes.md';",
                "fs.appendFileSync(process.env.GITHUB_OUTPUT, `release_notes_path=${path}\\n`);",
                "",
            ].join("\n"),
        });
        const step = b.h.one("Step", { name: "release_notes" }).id;
        const co = b.graph
            .out(step, "DECLARES")
            .map((e) => b.graph.node(e.to))
            .find((n) => n.type === "CallOutput")!;
        expect([co.name, b.h.props(co)]).toEqual(["release_notes_path", { provider: "command", opaque: false }]);
        const w = b.graph.edges.filter((e) => e.rel === "WRITES" && e.to === co.id).map((e) => b.graph.node(e.from));
        expect(w.map((n) => [n.type, n.file])).toEqual([
            ["Script", ".github/workflows/w.yml"],
            ["FileWrite", ".github/scripts/release_notes.mjs"],
        ]);
        // A literal value: the later reference's origin is the record's literal text, not an opaque command.
        const ref = b.h
            .all("IndexAccess")
            .find((n) => b.h.code(n) === "steps.release_notes.outputs.release_notes_path")!;
        expect(b.f.trace({ to: [ref.id] }).paths.map((p) => p.end)).toEqual([
            {
                kind: "constant",
                detail: "output release_notes_path: written as literal text by the analysed program (GITHUB_OUTPUT)",
            },
        ]);
        invariants(b.graph);
    });
});
