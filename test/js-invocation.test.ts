// Phase 6, Stage 5: Bash commands that run Node.js programs (`node f.js …`, node-shebang files). Exact continuous paths
// from YAML through the shell into the JavaScript process and back out of its stdout, the environment channel
// (exported only), context sensitivity per command, working-directory resolution, and the commands that stay
// unanalysed. Fixtures are inert (parsed, never executed).
import { describe, expect, it } from "vitest";
import { buildGraph, generate } from "../src/generate.js";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import { ALLOWED, FIXTURES, helpers } from "./helpers.js";

const WF = ".github/workflows/w.yml";
const r = generate(`${FIXTURES}phase6-node/invoke`);
const g = r.graph;
const h = helpers(g, r.sources);
const f = FlowGraph.fromGraph(g);
/** The `i`-th node of `type` in `file` whose source text is `code`. */
const at = (type: string, file: string, code: string, i = 0) => {
    const n = h.all(type, { file }).filter((x) => h.code(x) === code)[i];
    if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file}`);
    return n.id;
};
const cmd = (code: string, file = WF) => at("ShellCommand", file, code);
const node = (type: string, name: string, file: string) => h.one(type, { name, file, language: "javascript" }).id;
const path = (a: string, b: string) => f.trace({ from: [a], to: [b] }).paths[0] ?? null;
/** Each node of a path as `Type(name) file:line [call-string length]`. */
const steps = (p: FlowPath | null) =>
    p && p.nodes.map((n) => `${n.type}(${n.name ?? ""}) ${n.file}:${n.line} ${n.context.length}`);
const ends = (id: string) => [...new Set(f.trace({ from: [id] }).paths.map((p) => `${p.end.kind}: ${p.end.detail}`))];
const input = (name: string) => h.one("Input", { name }).id;

describe("bash -> javascript: arguments and standard output", () => {
    it('follows a step env value through `node x.js "$A"` into argv[2], console.log and back out of $(…)', () => {
        const out = at("Assign", WF, 'out=$(node scripts/x.js "$A")');
        const echo = at("StandardStream", WF, 'echo "$out"');
        const p = path(input("v"), echo)!;
        const site = cmd('node scripts/x.js "$A"');
        expect(steps(p)).toEqual([
            `Input(v) ${WF}:5 0`,
            `IndexAccess() ${WF}:12 0`,
            `Expression() ${WF}:12 0`,
            `EnvVar(A) ${WF}:12 0`,
            `EnvironmentEntry(A) ${WF}:14 0`,
            `ParamExp(A) ${WF}:15 0`,
            `DblQuoted() ${WF}:15 0`,
            `Word() ${WF}:15 0`,
            "ProcessArgument(argv[2]) scripts/x.js:1 1",
            "MemberExpression() scripts/x.js:2 1",
            "VariableDeclarator() scripts/x.js:2 1",
            "Identifier(value) scripts/x.js:3 1",
            "StandardStream(stdout) scripts/x.js:1 1",
            `StandardStream(stdout) ${WF}:15 0`,
            `StandardStream(stdout) ${WF}:15 0`,
            `CmdSubst() ${WF}:15 0`,
            `Word() ${WF}:15 0`,
            `Assign(out) ${WF}:15 0`,
            `ParamExp(out) ${WF}:16 0`,
            `DblQuoted() ${WF}:16 0`,
            `Word() ${WF}:16 0`,
            `StandardStream(stdout) ${WF}:16 0`,
        ]);
        // Definite up to the command's output (Phase 4 makes a command substitution's capture possible).
        expect(p.edges.slice(0, 14).map((e) => e.certainty)).toEqual(Array(14).fill("definite"));
        const calls = p.edges.filter((e) => e.call).map((e) => [e.via, e.call, e.site, e.channel ?? null]);
        expect(calls).toEqual([
            ["ARGUMENT", "enter", site, null],
            ["STDOUT", "exit", site, null],
        ]);
        expect(p.nodes.find((n) => n.type === "Assign")!.id).toBe(out);
        expect(h.props(g.node(node("ProcessArgument", "argv[2]", "scripts/x.js")))).toEqual({ index: "2" });
    });

    it("keeps two runs of the same program apart (context-sensitive: no cross-contamination)", () => {
        const out = at("Assign", WF, 'out=$(node scripts/x.js "$A")');
        const second = at("StandardStream", WF, 'node scripts/x.js "$W"');
        // Hard negatives: w never reaches the first run's captured output, v never the second run's output.
        expect(path(input("w"), out)).toBeNull();
        expect(path(input("v"), second)).toBeNull();
        expect(path(input("w"), second)).not.toBeNull();
        // The JavaScript nodes are shared (one module), only the call strings differ.
        const pa = node("ProcessArgument", "argv[2]", "scripts/x.js");
        const sites = g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.to === pa)
            .map((e) => JSON.parse(e.props!).site as string)
            .sort();
        expect(sites).toEqual(
            [
                cmd('node scripts/x.js "$A"'),
                cmd('node scripts/x.js "$W"'),
                cmd('node scripts/x.js "$1"', "scripts/run.sh"),
            ].sort()
        );
    });

    it("binds through a shell file that runs node (YAML -> inline bash -> shell file -> JavaScript)", () => {
        const p = path(h.one("EnvVar", { name: "V" }).id, node("StandardStream", "stdout", "scripts/x.js"))!;
        const run = cmd('./scripts/run.sh "$V"');
        const inner = cmd('node scripts/x.js "$1"', "scripts/run.sh");
        expect(steps(p)!.slice(4)).toEqual([
            `Word() ${WF}:25 0`,
            "ShellParameter($1) scripts/run.sh:1 1",
            "ParamExp(1) scripts/run.sh:3 1",
            "DblQuoted() scripts/run.sh:3 1",
            "Word() scripts/run.sh:3 1",
            "ProcessArgument(argv[2]) scripts/x.js:1 2",
            "MemberExpression() scripts/x.js:2 2",
            "VariableDeclarator() scripts/x.js:2 2",
            "Identifier(value) scripts/x.js:3 2",
            "StandardStream(stdout) scripts/x.js:1 2",
        ]);
        expect(p.nodes.at(-1)!.context).toEqual([run, inner]);
    });
});

describe("bash -> javascript: the process environment", () => {
    const env = (name: string) => node("EnvironmentEntry", name, name === "D" ? "scripts/helper.js" : "scripts/env.js");
    it("passes exported and command-local variables, never unexported ones", () => {
        const d = cmd("D=local node scripts/env.js");
        const pb = path(at("Assign", WF, "B=exported"), env("B"))!;
        expect(steps(pb)).toEqual([`Assign(B) ${WF}:19 0`, "EnvironmentEntry(B) scripts/env.js:1 1"]);
        const into = (name: string) =>
            g.edges
                .filter((e) => e.rel === "FLOWS_TO" && e.to === env(name))
                .map((e) => JSON.parse(e.props!))
                .map((p) => [g.node(p.site).line, p.via, p.channel, p.call]);
        expect(into("B")).toEqual([
            [21, "INHERITS", "environment", "enter"],
            [22, "INHERITS", "environment", "enter"],
        ]);
        // A command-local assignment reaches a read in a required helper (the process summary of the entry).
        const pd = path(at("Assign", WF, "D=local"), node("StandardStream", "stdout", "scripts/env.js"))!;
        expect(steps(pd)).toEqual([
            `Assign(D) ${WF}:21 0`,
            "EnvironmentEntry(D) scripts/helper.js:1 1",
            "MemberExpression() scripts/helper.js:2 2",
            "CallExpression() scripts/env.js:3 1",
            "StandardStream(stdout) scripts/env.js:1 1",
        ]);
        // Hard negative: `C=plain` without export is not in the child's environment.
        expect(path(at("Assign", WF, "C=plain"), env("C"))).toBeNull();
        expect(f.trace({ to: [env("C")] }).paths.map((p) => p.end.kind)).toEqual(["caller"]);
        // Into the helper through readEnv()'s call site, out again through its return.
        expect(pd.edges.map((e) => [e.via, e.call ?? null])).toEqual([
            ["INHERITS", "enter"],
            ["ENV", "enter"],
            ["RETURNS", "exit"],
            ["STDOUT", null],
        ]);
        // The second run has no D: only the first run's command-local value, through the first site.
        expect(into("D")).toEqual([[21, "INHERITS", "environment", "enter"]]);
        expect(g.edges.find((e) => e.rel === "FLOWS_TO" && e.to === env("D"))!.props).toContain(d);
        expect(r.node.programs.get("scripts/env.js")!.env.D).toEqual([env("D")]);
    });

    it("ends an argument the program does not read as unread-argument", () => {
        expect(ends(at("Word", WF, '"$B"'))).toEqual([
            "unread-argument: argument or environment of node: not read by scripts/env.js",
        ]);
    });
});

describe("bash -> javascript: resolution and unanalysed commands", () => {
    it("resolves the script against the shell's working directory; a wrong directory is unresolved", () => {
        const sub = g.out(cmd('node x.js "$S"'), "CALLS_SCRIPT").map((e) => g.node(e.to));
        expect(sub.map((t) => [t.type, t.name])).toEqual([["File", "sub/x.js"]]);
        expect(path(at("Word", WF, '"$S"'), node("StandardStream", "stdout", "sub/x.js"))).not.toBeNull();
        const root = g.out(cmd('node x.js "$T"'), "CALLS_SCRIPT").map((e) => g.node(e.to));
        expect(root.map((t) => [t.type, h.props(t).reason])).toEqual([
            ["UnresolvedReference", "no file x.js in the repository"],
        ]);
        // Hard negative: not bound to sub/x.js from the wrong directory.
        expect(path(at("Word", WF, '"$T"'), node("ProcessArgument", "argv[2]", "sub/x.js"))).toBeNull();
        expect(ends(at("Word", WF, '"$T"'))).toEqual([
            "unresolved-script: argument or environment of node: no file x.js in the repository",
        ]);
    });

    it("binds a node-shebang file run directly like `node file` (argv[2] = first word)", () => {
        const e = g.out(cmd('./tool "$U"'), "CALLS_SCRIPT")[0];
        expect([g.node(e.to).name, JSON.parse(e.props!)]).toEqual([
            "tool",
            { mode: "execute", interpreter: "shebang", language: "javascript", workspace: "assumed-checkout" },
        ]);
        const p = path(at("Word", WF, '"$U"'), node("StandardStream", "stdout", "tool"))!;
        expect(steps(p)).toEqual([
            `Word() ${WF}:28 0`,
            "ProcessArgument(argv[2]) tool:1 1",
            "MemberExpression() tool:3 1",
            "StandardStream(stdout) tool:1 1",
        ]);
        expect(r.node.programs.get("tool")!.shebang).toBe(true);
    });

    it("keeps Python, inline `node -e` and unparsed JavaScript unanalysed, each explained", () => {
        const x = (code: string) => at("Word", WF, '"$X"', ["python3", "node -e", "broken"].indexOf(code));
        expect(ends(x("python3"))).toEqual([
            "unsupported-language: argument or environment of python3: python3 code in repository file tools/gen.py is not analysed",
        ]);
        expect(ends(x("node -e"))).toEqual([
            "unsupported-language: argument or environment of node: inline code (-e/--eval) is not analysed",
        ]);
        expect(ends(x("broken"))).toEqual([
            "unparsed-script: argument or environment of node: scripts/broken.js has a syntax error",
        ]);
    });

    it("adds only allowed, attributed flows", () => {
        for (const e of g.edges.filter((x) => x.rel === "FLOWS_TO")) {
            const [a, b] = [g.node(e.from), g.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
            const p = JSON.parse(e.props!);
            if (p.call) expect(typeof p.site).toBe("string");
        }
        expect(g.dangling()).toEqual([]);
    });
});

describe("bash -> javascript: spread arguments and standard input", () => {
    const wf = [
        "on:",
        "  workflow_dispatch:",
        "    inputs:",
        "      v: {}",
        "jobs:",
        "  j:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - env:",
        "          A: ${{ inputs.v }}",
        "        run: |",
        '          ./scripts/all.sh first "$A"',
        '          echo "$A" | node scripts/stdin.js',
        "",
    ].join("\n");
    const sources = [
        { path: WF, text: wf },
        { path: "scripts/all.sh", text: '#!/bin/bash\nnode scripts/two.js "$@"\n' },
        { path: "scripts/two.js", text: "console.log(process.argv[2], process.argv[3], process.argv);\n" },
        { path: "scripts/stdin.js", text: 'const fs = require("fs");\nconsole.log(fs.readFileSync(0, "utf8"));\n' },
    ];
    const b = buildGraph(sources, "x");
    const bh = helpers(b.graph, sources);
    const bf = FlowGraph.fromGraph(b.graph);
    const js = (type: string, name: string, file: string) => bh.one(type, { name, file, language: "javascript" }).id;

    it('binds "$@" to every later argv index and the whole array, all possible (as the shell bind)', () => {
        const word = bh.all("Word", { file: "scripts/all.sh" }).find((w) => bh.code(w) === '"$@"')!.id;
        const into = b.graph.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.from === word && b.graph.node(e.to).type === "ProcessArgument")
            .map((e) => [b.graph.node(e.to).name, JSON.parse(e.props!).kind, JSON.parse(e.props!).certainty])
            .sort();
        expect(into).toEqual([
            ["argv", "member", "possible"],
            ["argv[2]", "member", "possible"],
            ["argv[3]", "member", "possible"],
        ]);
        // $A is the shell file's second argument: it reaches the program (through both sites), the literal does not flow.
        const p = bf.trace({
            from: [bh.one("Input", { name: "v" }).id],
            to: [js("ProcessArgument", "argv[3]", "scripts/two.js")],
        }).paths[0]!;
        expect(p.nodes.at(-1)!.context).toEqual([
            bh.all("ShellCommand", { file: WF }).find((c) => c.name === "./scripts/all.sh")!.id,
            bh.all("ShellCommand", { file: "scripts/all.sh" })[0].id,
        ]);
    });

    it("pipes a command's input into the program's stdin", () => {
        const p = bf.trace({
            from: [bh.one("Input", { name: "v" }).id],
            to: [js("StandardStream", "stdout", "scripts/stdin.js")],
        }).paths[0]!;
        expect(p.nodes.slice(-4).map((n) => `${n.type} ${n.file} ${n.context.length}`)).toEqual([
            `StandardStream ${WF} 0`,
            "StandardStream scripts/stdin.js 1",
            "CallExpression scripts/stdin.js 1",
            "StandardStream scripts/stdin.js 1",
        ]);
        expect(p.edges.find((e) => e.via === "STDIN" && e.call)).toMatchObject({ call: "enter" });
    });
});
