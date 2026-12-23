// Phase 4, Stage 6: shell files run, sourced or handed to an interpreter by other scripts. Resolution (CALLS_SCRIPT),
// interprocedural flow through execution and sourcing, exact paths with their call strings, and hard negatives.
import { describe, expect, it } from "vitest";
import { buildGraph, discover, repositoryFiles } from "../src/generate.js";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import { readFileSync } from "node:fs";
import { ALLOWED, FIXTURES, helpers } from "./helpers.js";

const WF = ".github/workflows/w.yml";

/** A graph of `files` (path -> text), plus repository files that are not read (`extra`), and lookups over it. */
function build(files: Record<string, string>, extra: string[] = []) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const r = buildGraph(sources, "x", [...sources.map((s) => s.path), ...extra]);
    const g = r.graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    /** The `i`-th bash node of `type` in `file` whose source text is `code`. */
    const at = (type: string, file: string, code: string, i = 0) => {
        const n = h.all(type, { file }).filter((x) => x.language === "bash" && h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file} #${i}`);
        return n.id;
    };
    const cmd = (file: string, code: string, i = 0) => at("ShellCommand", file, code, i);
    const path = (a: string, b: string, context: string[] = []) =>
        f.trace({ from: [a], to: [b], context }).paths[0] ?? null;
    /** Each node of a path as `type file:line [call-string length]`. */
    const steps = (p: FlowPath | null) =>
        p && p.nodes.map((n) => `${n.type} ${n.file ?? ""}:${n.line ?? ""} ${n.context.length}`);
    const ends = (id: string) =>
        f
            .trace({ from: [id] })
            .paths.map((p) => `${p.end.kind} ${p.nodes.at(-1)!.file ?? ""}`)
            .sort();
    const origins = (id: string) =>
        f
            .trace({ to: [id] })
            .paths.map((p) => `${p.end.kind} ${p.nodes[0].type} ${p.nodes[0].name ?? ""}`.trim())
            .sort();
    /** CALLS_SCRIPT edges: `file:line command -> target`, the target a path or `?reason`. */
    const calls = () =>
        g.edges
            .filter((e) => e.rel === "CALLS_SCRIPT")
            .map((e) => {
                const [a, b] = [g.node(e.from), g.node(e.to)];
                const to = b.type === "File" ? b.name : `?${h.props(b).reason}`;
                return `${a.file}:${a.line} ${a.name} -> ${to}`;
            });
    return { ...r, g, h, f, at, cmd, path, steps, ends, origins, calls, sources };
}
const job = (steps: string[], extra: string[] = []) =>
    [
        "on:",
        "  workflow_dispatch:",
        "    inputs:",
        "      v: {}",
        "      w: {}",
        "jobs:",
        "  j:",
        "    runs-on: ubuntu-latest",
        ...extra,
        "    steps:",
        ...steps,
        "",
    ].join("\n");
const run = (script: string, more: string[] = []) => [
    "      - run: |",
    ...script.split("\n").map((l) => `          ${l}`),
    ...more,
];
const input = (t: ReturnType<typeof build>, name: string) => t.h.one("Input", { name }).id;
const wellFormed = (t: ReturnType<typeof build>) => {
    for (const e of t.g.edges) {
        if (e.rel !== "FLOWS_TO") continue;
        const [a, b] = [t.g.node(e.from), t.g.node(e.to)];
        expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
    }
    expect(t.g.dangling()).toEqual([]);
    for (const n of t.g.nodes.values())
        if (n.layer === "semantic" || n.type === "UnresolvedReference")
            expect(t.g.out(n.id, "DERIVED_FROM"), n.id).toHaveLength(1);
};

describe("execution of a repository script", () => {
    const t = build({
        [WF]: job([
            ...run('bash scripts/x.sh "$V"', ["        env:", "          V: ${{ inputs.v }}"]),
            ...run('X=$(./scripts/echo.sh "$P")\necho "$X" > first.txt', [
                "        env:",
                "          P: ${{ inputs.v }}",
            ]),
            ...run('Y=$(./scripts/echo.sh "$Q")\necho "$Y" > second.txt', [
                "        env:",
                "          Q: ${{ inputs.w }}",
            ]),
        ]),
        "scripts/x.sh": '#!/bin/bash\necho "$1" > out.txt\n./scripts/y.sh "$1"\n',
        "scripts/y.sh": '#!/bin/bash\ncurl "$1"\n',
        "scripts/echo.sh": '#!/bin/bash\necho "$1"\n',
        "scripts/unrelated.sh": 'echo "$1" > unrelated.txt\n',
    });

    it("resolves each script command to its file", () => {
        expect(t.calls()).toEqual([
            `${WF}:11 bash -> scripts/x.sh`,
            `${WF}:15 ./scripts/echo.sh -> scripts/echo.sh`,
            `${WF}:20 ./scripts/echo.sh -> scripts/echo.sh`,
            "scripts/x.sh:3 ./scripts/y.sh -> scripts/y.sh",
        ]);
        const e = t.g.out(t.cmd(WF, 'bash scripts/x.sh "$V"'), "CALLS_SCRIPT")[0];
        expect(JSON.parse(e.props!)).toEqual({ mode: "execute", interpreter: "bash", workspace: "assumed-checkout" });
        expect(
            t.h.props(t.g.node(t.g.out(t.cmd("scripts/x.sh", './scripts/y.sh "$1"'), "CALLS_SCRIPT")[0].to))
        ).toMatchObject({ dialect: "bash" });
        wellFormed(t);
    });

    it("carries a workflow input into $1 of the script and on to its file write", () => {
        const p = t.path(input(t, "v"), t.at("FileWrite", "scripts/x.sh", "> out.txt"))!;
        expect(t.steps(p)).toEqual([
            `Input ${WF}:4 0`,
            `IndexAccess ${WF}:13 0`,
            `Expression ${WF}:13 0`,
            `EnvVar ${WF}:13 0`,
            `EnvironmentEntry ${WF}:10 0`,
            `ParamExp ${WF}:11 0`,
            `DblQuoted ${WF}:11 0`,
            `Word ${WF}:11 0`,
            "ShellParameter scripts/x.sh:1 1",
            "ParamExp scripts/x.sh:2 1",
            "DblQuoted scripts/x.sh:2 1",
            "Word scripts/x.sh:2 1",
            "StandardStream scripts/x.sh:2 1",
            "FileWrite scripts/x.sh:2 1",
        ]);
        const enter = p.edges.find((e) => e.call)!;
        expect(enter).toMatchObject({
            via: "ARGUMENT",
            call: "enter",
            site: t.cmd(WF, 'bash scripts/x.sh "$V"'),
            certainty: "definite",
            workspace: "assumed-checkout",
        });
        expect(p.end.kind).toBe("file-write");
    });

    it("stacks the call string through a nested script", () => {
        const curl = t.cmd("scripts/y.sh", 'curl "$1"');
        const p = t.path(input(t, "v"), curl)!;
        const sites = [t.cmd(WF, 'bash scripts/x.sh "$V"'), t.cmd("scripts/x.sh", './scripts/y.sh "$1"')];
        expect(p.nodes.at(-1)!.context).toEqual(sites);
        expect(p.nodes.find((n) => n.file === "scripts/x.sh")!.context).toEqual(sites.slice(0, 1));
        expect(p.edges.filter((e) => e.call).map((e) => [e.via, e.site])).toEqual([
            ["ARGUMENT", sites[0]],
            ["ARGUMENT", sites[1]],
        ]);
        // Also into the first capture (P); never into the second (Q).
        expect(
            t.f
                .trace({ from: [input(t, "v")] })
                .paths.map((x) => x.end.kind)
                .sort()
        ).toEqual(["external-command", "file-state", "file-state"]); // Phase 5: into the files' versions
    });

    it("returns a script's output to the invocation that ran it, not to the other", () => {
        const first = t.at("FileWrite", WF, "> first.txt");
        const second = t.at("FileWrite", WF, "> second.txt");
        const p = t.path(input(t, "v"), first)!;
        expect(p.end.kind).toBe("file-write");
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.via])).toEqual([
            ["enter", "ARGUMENT"],
            ["exit", "STDOUT"],
        ]);
        const inside = p.nodes.filter((n) => n.file === "scripts/echo.sh");
        expect(inside.map((n) => n.type)).toEqual([
            "ShellParameter",
            "ParamExp",
            "DblQuoted",
            "Word",
            "StandardStream",
            "StandardStream",
        ]);
        for (const n of inside) expect(n.context).toEqual([t.cmd(WF, './scripts/echo.sh "$P"')]);
        // Hard negatives: v never reaches the second capture, w never the first.
        expect(t.path(input(t, "v"), second)).toBeNull();
        expect(t.path(input(t, "w"), first)).toBeNull();
        expect(t.path(input(t, "w"), second)).not.toBeNull();
    });

    it("gives files no script runs no flow from the workflow", () => {
        const u = t.at("FileWrite", "scripts/unrelated.sh", "> unrelated.txt");
        for (const i of ["v", "w"]) expect(t.path(input(t, i), u)).toBeNull();
        expect(t.origins(t.at("ParamExp", "scripts/unrelated.sh", "$1"))).toEqual(["caller ShellParameter $1"]);
    });
});

describe("environment of a child process", () => {
    const t = build({
        [WF]: job(
            run(
                [
                    "EXP=exported",
                    "export EXP",
                    "LOC=unexported",
                    "IN=$(cat in.txt) ./scripts/env.sh",
                    "./scripts/set.sh",
                    'echo "$CHILD" > parent.txt',
                ].join("\n"),
                ["        env:", "          YAMLV: ${{ inputs.v }}"]
            )
        ),
        "scripts/env.sh": [
            "#!/bin/bash",
            'echo "$EXP" > exp.txt',
            'echo "$LOC" > loc.txt',
            'echo "$IN" > in.txt',
            'echo "$YAMLV" > yaml.txt',
            'echo "$GITHUB_SHA" > sha.txt',
            "./scripts/nested.sh",
            "",
        ].join("\n"),
        "scripts/nested.sh": '#!/bin/bash\necho "$YAMLV" > nested.txt\n',
        "scripts/set.sh": "#!/bin/bash\nCHILD=set\nexport CHILD\n",
    });
    const read = (file: string, name: string) => t.at("ParamExp", file, `$${name}`);

    it("passes exported variables and the command's own assignments, never unexported ones", () => {
        expect(t.origins(read("scripts/env.sh", "EXP"))).toEqual(["constant Assign EXP"]);
        // Phase 5: in.txt is read before env.sh writes it: its content at job start.
        expect(t.origins(read("scripts/env.sh", "IN"))).toEqual(["initial-file ResourceVersion in.txt"]);
        // Hard negative: LOC is a shell variable of the caller, not in the child's environment.
        expect(t.path(t.at("Assign", WF, "LOC=unexported"), read("scripts/env.sh", "LOC"))).toBeNull();
        expect(t.origins(read("scripts/env.sh", "LOC"))).toEqual(["caller EnvironmentEntry LOC"]);
        const p = t.path(t.at("Assign", WF, "EXP=exported"), read("scripts/env.sh", "EXP"))!;
        expect(t.steps(p)).toEqual([
            `Assign ${WF}:11 0`,
            "EnvironmentEntry scripts/env.sh:1 1",
            "ParamExp scripts/env.sh:2 1",
        ]);
        expect(p.edges.map((e) => [e.via, e.call ?? null, e.channel ?? null])).toEqual([
            ["INHERITS", "enter", "environment"],
            ["INHERITS", null, "environment"],
        ]);
    });

    it("passes the YAML environment on through nested scripts, and binds runner variables directly", () => {
        const p = t.path(input(t, "v"), read("scripts/nested.sh", "YAMLV"))!;
        expect(p.nodes.slice(4).map((n) => `${n.type} ${n.file} ${n.context.length}`)).toEqual([
            `EnvironmentEntry ${WF} 0`,
            "EnvironmentEntry scripts/env.sh 1",
            "EnvironmentEntry scripts/nested.sh 2",
            "ParamExp scripts/nested.sh 2",
        ]);
        expect(t.origins(read("scripts/env.sh", "GITHUB_SHA"))).toEqual(["platform RunnerVariable GITHUB_SHA"]);
        expect(t.h.all("EnvironmentEntry", { file: "scripts/env.sh" }).map((n) => n.name)).not.toContain("GITHUB_SHA");
    });

    it("never returns a child's assignments to its parent", () => {
        expect(t.path(t.at("Assign", "scripts/set.sh", "CHILD=set"), read(WF, "CHILD"))).toBeNull();
        expect(t.origins(read(WF, "CHILD"))).toEqual(["unknown-variable ParamExp CHILD"]);
        wellFormed(t);
    });
});

describe("sourcing", () => {
    const t = build({
        [WF]: job(
            run(
                [
                    "SECRET=caller",
                    "source scripts/lib.sh",
                    'echo "$FROM_LIB" > lib-var.txt',
                    'greet "$W"',
                    ". ./scripts/dot.sh",
                    'echo "$DOT" > dot.txt',
                ].join("\n"),
                ["        env:", "          W: ${{ inputs.w }}"]
            )
        ),
        "scripts/lib.sh": ['FROM_LIB="lib $SECRET"', "greet() {", '  echo "hello $1" > greet.txt', "}", ""].join("\n"),
        "scripts/dot.sh": "DOT=dotted\n",
    });

    it("resolves source and . alike", () => {
        expect(t.calls()).toEqual([`${WF}:12 source -> scripts/lib.sh`, `${WF}:15 . -> scripts/dot.sh`]);
        expect(JSON.parse(t.g.out(t.cmd(WF, "source scripts/lib.sh"), "CALLS_SCRIPT")[0].props!)).toEqual({
            mode: "source",
            interpreter: null,
            workspace: "assumed-checkout",
        });
    });

    it("reads the caller's unexported variables and sets variables seen after the source (possible)", () => {
        const into = t.path(
            t.at("Assign", WF, "SECRET=caller"),
            t.at("Assign", "scripts/lib.sh", 'FROM_LIB="lib $SECRET"')
        )!;
        expect(t.steps(into)).toEqual([
            `Assign ${WF}:11 0`,
            "ImplicitInput scripts/lib.sh:1 1",
            "ParamExp scripts/lib.sh:1 1",
            "DblQuoted scripts/lib.sh:1 1",
            "Word scripts/lib.sh:1 1",
            "Assign scripts/lib.sh:1 1",
        ]);
        const p = t.path(t.at("Assign", WF, "SECRET=caller"), t.at("FileWrite", WF, "> lib-var.txt"))!;
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.via])).toEqual([
            ["enter", "BINDS"],
            ["exit", "RETURNS"],
        ]);
        expect(p.certainty).toBe("possible");
        expect(t.h.props(t.g.node(p.nodes.find((n) => n.type === "CallOutput")!.id))).toMatchObject({
            provider: "source",
        });
        expect(t.origins(t.at("ParamExp", WF, "$DOT"))).toEqual(["constant Assign DOT"]);
    });

    it("binds a call of a sourced function at the caller's site", () => {
        const call = t.cmd(WF, 'greet "$W"');
        expect(t.h.props(t.g.node(call)).kind).toBe("function");
        const p = t.path(input(t, "w"), t.at("FileWrite", "scripts/lib.sh", "> greet.txt"))!;
        expect(p.nodes.at(-1)!.context).toEqual([call]);
        expect(p.edges.filter((e) => e.call).map((e) => [e.via, e.site])).toEqual([["ARGUMENT", call]]);
        wellFormed(t);
    });
});

describe("resolution", () => {
    const t = build(
        {
            [WF]: job([
                ...run("./run.sh", ["        working-directory: sub"]),
                ...run('cd tools && ./gen.sh "$V"\n./../../outside.sh "$V"\ncd "$D"; ./scripts/x.sh "$V"', [
                    "        env:",
                    "          V: ${{ inputs.v }}",
                ]),
                ...run(
                    [
                        '"$GITHUB_WORKSPACE/scripts/x.sh" "$V"',
                        './tools/notes "$V"',
                        'python3 tools/gen.py "$V"',
                        './scripts/missing.sh "$V"',
                        "x.sh",
                        'bash "$S" "$V"',
                        '"$GITHUB_ACTION_PATH/x.sh"',
                    ].join("\n"),
                    ["        env:", "          V: ${{ inputs.v }}"]
                ),
                ...run("./run.sh", ["        working-directory: ${{ inputs.w }}"]),
            ]),
            "run.sh": 'echo root > "$GITHUB_OUTPUT"\n',
            "sub/run.sh": 'echo sub > "$GITHUB_OUTPUT"\n',
            "tools/gen.sh": 'echo "$1"\n',
            "scripts/x.sh": 'echo "$1"\n',
        },
        ["tools/notes", "tools/gen.py", "README.md"]
    );

    it("resolves against the working directory and static cd, and says why it cannot", () => {
        expect(t.calls()).toEqual([
            `${WF}:11 ./run.sh -> sub/run.sh`,
            `${WF}:14 ./gen.sh -> tools/gen.sh`,
            `${WF}:15 ./../../outside.sh -> ?path leaves the repository`,
            `${WF}:16 ./scripts/x.sh -> ?working directory unknown (computed cd, or inside a function)`,
            `${WF}:20 $GITHUB_WORKSPACE/scripts/x.sh -> scripts/x.sh`,
            `${WF}:21 ./tools/notes -> ?tools/notes is not a shell file`,
            `${WF}:22 python3 -> tools/gen.py`,
            `${WF}:23 ./scripts/missing.sh -> ?no file scripts/missing.sh in the repository`,
            `${WF}:24 x.sh -> ?command looked up in PATH`,
            `${WF}:25 bash -> ?dynamic path`,
            `${WF}:26 $GITHUB_ACTION_PATH/x.sh -> ?$GITHUB_ACTION_PATH outside a composite action step`,
            `${WF}:30 ./run.sh -> ?working directory unknown (computed or absolute working-directory)`,
        ]);
        // Hard negative: the step's working directory is sub, never the root.
        expect(t.g.out(t.cmd(WF, "./run.sh"), "CALLS_SCRIPT").map((e) => t.g.node(e.to).name)).toEqual(["sub/run.sh"]);
        const unresolved = t.h.all("UnresolvedReference", { language: "bash" });
        expect(unresolved).toHaveLength(8);
        for (const u of unresolved) expect(u.layer).toBe("reference");
        wellFormed(t);
    });

    it("hands an interpreter's file over as a File of its language, without parsing it", () => {
        const py = t.h.one("File", { name: "tools/gen.py" });
        expect([py.layer, py.language, t.g.out(py.id, "CONTAINS")]).toEqual(["repository", "python", []]);
        expect(JSON.parse(t.g.out(t.cmd(WF, 'python3 tools/gen.py "$V"'), "CALLS_SCRIPT")[0].props!)).toEqual({
            mode: "interpreter",
            interpreter: "python3",
            language: "python",
            workspace: "assumed-checkout",
        });
        const repo = t.h.one("Repository");
        // (tools/notes, run directly though not a shell file, follows: its READ links the repository file.)
        expect(t.g.out(repo.id, "CONTAINS").find((e) => e.to === py.id)).toMatchObject({ idx: 5 });
        expect(t.h.all("File", { name: "README.md" })).toEqual([]);
        const end = t.f
            .trace({ from: [input(t, "v")] })
            .paths.find((p) => p.nodes.at(-1)!.id === t.cmd(WF, 'python3 tools/gen.py "$V"'))!.end;
        expect(end).toEqual({
            kind: "unsupported-language",
            detail: "argument or environment of python3: python3 code in repository file tools/gen.py is not analysed",
        });
    });

    it("ends arguments at unresolved scripts with the reason, and continues into resolved ones", () => {
        const ends = t.f
            .trace({ from: [input(t, "v")] })
            .paths.map((p) => `${p.end.kind}: ${p.end.detail}`)
            .filter((x) => !x.startsWith("log") && !x.startsWith("unsupported"))
            .sort();
        expect(ends).toEqual([
            "unresolved-script: argument or environment of ./../../outside.sh: path leaves the repository",
            "unresolved-script: argument or environment of ./scripts/missing.sh: no file scripts/missing.sh in the repository",
            "unresolved-script: argument or environment of ./scripts/x.sh: working directory unknown (computed cd, or inside a function)",
            "unresolved-script: argument or environment of ./tools/notes: tools/notes is not a shell file",
            "unresolved-script: argument or environment of bash: dynamic path",
        ]);
        const logs = t.f.trace({ from: [input(t, "v")] }).paths.filter((p) => p.end.kind === "log");
        expect(logs.map((p) => p.nodes.at(-1)!.file).sort()).toEqual([WF, WF]);
        expect(logs.map((p) => p.nodes.some((n) => n.file === "scripts/x.sh"))).toContain(true);
        expect(logs.map((p) => p.nodes.some((n) => n.file === "tools/gen.sh"))).toContain(true);
    });
});

describe("composite actions, reusable workflows and recursion", () => {
    const action = ".github/actions/a/action.yml";
    const reusable = ".github/workflows/r.yml";
    const t = build({
        [WF]: [
            "on:",
            "  workflow_dispatch:",
            "    inputs:",
            "      v: {}",
            "jobs:",
            "  a:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: ./.github/actions/a",
            "        with:",
            "          x: ${{ inputs.v }}",
            "  r:",
            "    uses: ./.github/workflows/r.yml",
            "    with:",
            "      y: ${{ inputs.v }}",
            "",
        ].join("\n"),
        [action]: [
            "inputs:",
            "  x: {}",
            "runs:",
            "  using: composite",
            "  steps:",
            "    - shell: bash",
            "      run: |",
            '        "$GITHUB_ACTION_PATH/entry.sh"',
            "      env:",
            "        X: ${{ inputs.x }}",
            "",
        ].join("\n"),
        ".github/actions/a/entry.sh": 'echo "$X" > "$GITHUB_OUTPUT"\n',
        [reusable]: [
            "on:",
            "  workflow_call:",
            "    inputs:",
            "      y: { type: string }",
            "jobs:",
            "  j:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            '      - run: ./scripts/loop.sh "${{ inputs.y }}"',
            "",
        ].join("\n"),
        "scripts/loop.sh": 'echo "$1" >> log.txt\n./scripts/loop.sh "$1"\n',
    });

    it("runs a repository script from a composite action through $GITHUB_ACTION_PATH", () => {
        const fw = t.at("FileWrite", ".github/actions/a/entry.sh", '> "$GITHUB_OUTPUT"');
        const p = t.path(input(t, "v"), fw)!;
        expect(p.end.kind).toBe("runner-file");
        const step = t.h.one("Step", { file: WF }).id;
        expect(p.nodes.at(-1)!.context).toEqual([step, t.cmd(action, '"$GITHUB_ACTION_PATH/entry.sh"')]);
        expect(p.nodes.map((n) => n.type)).toContain("EnvironmentEntry");
    });

    it("runs a repository script from a reusable workflow, and stops recursion", () => {
        const job = t.h.one("Job", { name: "r" }).id;
        const site = t.cmd(reusable, './scripts/loop.sh "${{ inputs.y }}"');
        const inner = t.cmd("scripts/loop.sh", './scripts/loop.sh "$1"');
        const p = t.path(input(t, "v"), t.at("FileWrite", "scripts/loop.sh", ">> log.txt"))!;
        expect(p.nodes.at(-1)!.context).toEqual([job, site]);
        const r = t.f.trace({ from: [input(t, "v")] });
        expect(r.incomplete.map((x) => x.reason)).toContain(`recursive invocation at ${inner} not expanded`);
        expect(t.h.all("Diagnostic").filter((d) => d.name === "SHELL_ANALYSIS_LIMIT")).toEqual([]);
        wellFormed(t);
    });
});

describe("the repository snapshot", () => {
    it("passes every file path to the graph, not only the parsed ones", () => {
        const root = `${FIXTURES}phase4`;
        const paths = repositoryFiles(root);
        expect(paths).toContain("tools/notes");
        expect(discover(root, paths)).not.toContain("tools/notes");
        const sources = discover(root, paths).map((p) => ({ path: p, text: readFileSync(`${root}/${p}`, "utf8") }));
        sources.push({ path: WF, text: job(run("python3 tools/gen\n./tools/notes")) });
        const { graph: g } = buildGraph(sources, "p4", paths);
        const h = helpers(g, sources);
        expect(h.one("File", { name: "tools/gen" }).language).toBe("python");
        const notes = g.edges.find((e) => e.rel === "CALLS_SCRIPT" && g.node(e.from).name === "./tools/notes")!;
        expect(h.props(g.node(notes.to)).reason).toBe("tools/notes is not a shell file");
    });
});

describe("review fixes", () => {
    it("passes a YAML env variable reassigned without export to a child process (it stays exported)", () => {
        const t = build({
            [WF]: [
                "on: push",
                "jobs:",
                "  j:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                '      - env: { NAME: "${{ github.head_ref }}" }',
                "        run: |",
                '          NAME="v-$NAME"',
                "          OTHER=x",
                "          ./x.sh",
                "",
            ].join("\n"),
            "x.sh": 'echo "$NAME $OTHER" >> "$GITHUB_ENV"\n',
        });
        const write = t.at("FileWrite", "x.sh", '>> "$GITHUB_ENV"');
        const head = t.h.one("ContextProperty", { name: "github.head_ref" }).id;
        const p = t.path(head, write)!;
        expect(p.nodes.map((n) => n.type)).toContain("Assign"); // through the reassignment, not around it
        // OTHER was never exported: it does not reach the child (hard negative).
        expect(t.path(t.at("Assign", WF, "OTHER=x"), write)).toBeNull();
    });

    it("labels a filter's output read from a file operand as command output, not a constant", () => {
        const t = build({
            [WF]: [
                "on: push",
                "jobs:",
                "  j:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                "      - run: |",
                "          V=$(jq -r .version version.json)",
                '          echo "$V"',
                "",
            ].join("\n"),
        });
        const echo = t.cmd(WF, 'echo "$V"');
        const out = t.h.out(echo, "DECLARES").find((n) => n.type === "StandardStream" && n.name === "stdout")!;
        expect(t.origins(out.id)).toEqual(["command-output StandardStream stdout"]);
        const [p] = t.f.trace({ to: [out.id] }).paths;
        expect(p.end.detail).toBe("output of jq (external)");
    });
});
