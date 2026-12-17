// Phase 4, Stage 5: YAML-to-Bash boundary binding. Exact paths across the boundary (environment, command text,
// runner variables, composite actions, reusable workflows) and hard negatives.
import { describe, expect, it } from "vitest";
import { buildGraph, generate } from "../src/generate.js";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import type { Graph } from "../src/graph.js";
import { ALLOWED, FIXTURES, helpers } from "./helpers.js";

const WF = ".github/workflows/w.yml";
const ACTION = ".github/actions/a/action.yml";

function build(sources: { path: string; text: string }[]) {
    const r = buildGraph(sources, "x");
    return { ...r, ...tools(r.graph, sources) };
}
const wf = (text: string) => build([{ path: WF, text }]);

function tools(g: Graph, sources: { path: string; text: string }[]) {
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const bash = (type: string, code: string, i = 0) => {
        const n = h.all(type).filter((x) => x.language === "bash" && h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} #${i}`);
        return n.id;
    };
    const read = (code: string, i = 0) => bash("ParamExp", code, i);
    const named = (type: string, name: string, i = 0) => {
        const n = h.all(type).filter((x) => x.name === name)[i];
        if (!n) throw new Error(`no ${type} ${name} #${i}`);
        return n.id;
    };
    const path = (a: string, b: string, context: string[] = []) =>
        f.trace({ from: [a], to: [b], context }).paths[0] ?? null;
    const kinds = (p: FlowPath | null) => p && p.edges.map((e) => `${e.kind}/${e.via}`);
    const types = (p: FlowPath | null) => p && p.nodes.map((n) => n.type);
    /** Backward origins of `id`: "<end kind> <type> <name>". */
    const origins = (id: string, context: string[] = []) =>
        f
            .trace({ to: [id], context })
            .paths.map((p) => `${p.end.kind} ${p.nodes[0].type} ${p.nodes[0].name ?? ""}`.trim())
            .sort();
    const ends = (id: string) => [...new Set(f.trace({ from: [id] }).paths.map((p) => p.end.kind))].sort();
    const into = (id: string) => g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === id);
    return { h, f, bash, read, named, path, kinds, types, origins, ends, into };
}

const job = (steps: string[], env: string[] = []) =>
    [
        "on: push",
        "jobs:",
        "  j:",
        "    runs-on: ubuntu-latest",
        ...(env.length ? ["    env:", ...env.map((e) => `      ${e}`)] : []),
        "    steps:",
        ...steps,
        "",
    ].join("\n");

describe("environment channel", () => {
    it("flows a YAML env value through its EnvironmentEntry into a read, a file and a command argument", () => {
        const t = wf(job(['      - run: |\n          echo "$V" > out.txt\n          curl "$V"'], ["V: hi"]));
        const v = t.named("EnvVar", "V");
        const entry = t.named("EnvironmentEntry", "V");
        const p = t.path(v, t.h.one("FileWrite").id)!;
        expect(t.types(p)).toEqual([
            "EnvVar",
            "EnvironmentEntry",
            "ParamExp",
            "DblQuoted",
            "Word",
            "StandardStream",
            "FileWrite",
        ]);
        expect(t.kinds(p)).toEqual([
            "value/SCOPES",
            "value/INHERITS",
            "value/SON",
            "value/SON",
            "value/ARGUMENT",
            "value/STDOUT",
        ]);
        expect(p.edges[1]).toMatchObject({ channel: "environment", certainty: "definite" });
        expect(p.certainty).toBe("definite");
        // Phase 5: past the file write into the file's version, which no later operation reads.
        expect(t.ends(v)).toEqual(["external-command", "file-state"]);
        expect(t.origins(t.read("$V", 1))).toEqual(["constant EnvVar V"]);
        expect(t.path(entry, t.read("$V"))!.edges[0]).not.toHaveProperty("call");
    });

    it("binds only the step's value when the step env shadows the job env", () => {
        const t = wf(job(['      - env: { V: step }\n        run: echo "$V"'], ["V: job"]));
        const [jobV, stepV] = [t.named("EnvVar", "V", 0), t.named("EnvVar", "V", 1)];
        expect(t.origins(t.read("$V"))).toEqual(["constant EnvVar V"]);
        expect(t.path(stepV, t.read("$V"))).not.toBeNull();
        expect(t.path(jobV, t.read("$V"))).toBeNull();
    });

    it("weakens the environment's value to possible when the script may assign the variable first", () => {
        const t = wf(job(['      - run: |\n          test -n "$1" && V=x\n          echo "${#V}"'], ["V: hi"]));
        const flows = t.into(t.read("${#V}")).map((x) => [t.graph.node(x.from).type, JSON.parse(x.props!)]);
        expect(flows).toEqual([
            ["Assign", { kind: "size", certainty: "possible", via: "REACHES" }],
            ["EnvironmentEntry", { kind: "size", certainty: "possible", via: "INHERITS", channel: "environment" }],
        ]);
    });

    it("binds a function's free read at its top-level call site, through a call edge", () => {
        const t = wf(job(['      - run: |\n          f() { echo "$V"; }\n          f'], ["V: hi"]));
        const implicit = t.h.all("ImplicitInput").find((n) => n.language === "bash")!;
        const [e] = t.into(implicit.id);
        expect(t.graph.node(e.from).type).toBe("EnvironmentEntry");
        expect(JSON.parse(e.props!)).toEqual({
            kind: "value",
            certainty: "definite",
            via: "INHERITS",
            channel: "environment",
            call: "enter",
            site: t.h.all("ShellCommand").find((c) => c.name === "f")!.id,
        });
        expect(t.path(t.named("EnvVar", "V"), t.read("$V"))!.contextDependent).toBe(true);
    });

    it("leaves an undeclared variable unbound, even when another job declares it", () => {
        const t = wf(
            [
                "on: push",
                "jobs:",
                "  a:",
                "    runs-on: ubuntu-latest",
                "    env: { FOO: other }",
                "    steps: [{ run: echo }]",
                "  b:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                '      - run: echo "$FOO"',
                "",
            ].join("\n")
        );
        expect(t.into(t.read("$FOO"))).toEqual([]);
        expect(t.path(t.named("EnvVar", "FOO"), t.read("$FOO"))).toBeNull();
        const [p] = t.f.trace({ to: [t.read("$FOO")] }).paths;
        expect(p.end).toEqual({
            kind: "unknown-variable",
            detail: "FOO: not declared in YAML env, not a runner variable, not written to GITHUB_ENV by an earlier step of the job that Espyal parses (opaque actions or unparsed programs may still set it)",
        });
    });

    it("never carries a shell variable from one step's script into a later step's", () => {
        const t = wf(job(["      - run: export V=1", '      - run: echo "$V"']));
        expect(t.path(t.bash("Assign", "V=1"), t.read("$V"))).toBeNull();
        expect(t.origins(t.read("$V"))).toEqual(["unknown-variable ParamExp V"]);
    });
});

describe("runner variables", () => {
    const t = wf(
        job(
            [
                "      - env: { GITHUB_SHA: fake, CI: yes }",
                "        run: |",
                '          jq . "$GITHUB_EVENT_PATH" > "$GITHUB_WORKSPACE/e.json"',
                '          echo "$GITHUB_SHA $CI"',
            ],
            []
        )
    );

    it("binds documented runner variables to their RunnerVariable identity (a platform origin)", () => {
        expect(t.origins(t.read("$GITHUB_EVENT_PATH"))).toEqual(["platform RunnerVariable GITHUB_EVENT_PATH"]);
        expect(t.origins(t.read("$GITHUB_WORKSPACE"))).toEqual(["platform RunnerVariable GITHUB_WORKSPACE"]);
        const rv = t.graph.node(t.named("RunnerVariable", "GITHUB_EVENT_PATH"));
        expect(rv).toMatchObject({ layer: "synthetic", language: "github-actions", file: null });
        expect(t.h.props(rv)).toEqual({ provider: "runner", kind: "path" });
        expect(t.h.props(t.graph.node(t.named("RunnerVariable", "GITHUB_SHA")))).toEqual({
            provider: "runner",
            kind: "value",
        });
        const [e] = t.into(t.read("$GITHUB_EVENT_PATH"));
        expect(JSON.parse(e.props!)).toEqual({
            kind: "value",
            certainty: "definite",
            via: "RUNNER",
            channel: "environment",
        });
    });

    it("keeps a YAML env GITHUB_* value from the read (ineffective), and binds both values of CI", () => {
        const sha = t.named("EnvironmentEntry", "GITHUB_SHA");
        expect(t.h.props(t.graph.node(sha)).ineffective).toBe(true);
        expect(t.path(t.named("EnvVar", "GITHUB_SHA"), t.read("$GITHUB_SHA"))).toBeNull();
        expect(t.origins(t.read("$GITHUB_SHA"))).toEqual(["platform RunnerVariable GITHUB_SHA"]);
        expect(t.ends(t.named("EnvVar", "GITHUB_SHA"))).toEqual(["ineffective-env"]);
        expect(t.h.props(t.graph.node(t.named("EnvironmentEntry", "CI"))).ineffective).toBeUndefined();
        expect(t.origins(t.read("$CI"))).toEqual(["constant EnvVar CI", "platform RunnerVariable CI"]);
        expect(t.into(t.read("$CI")).map((e) => JSON.parse(e.props!).certainty)).toEqual(["possible", "possible"]);
    });
});

describe("command-text channel", () => {
    const dispatch = (run: string) =>
        wf(
            [
                "on:",
                "  workflow_dispatch:",
                "    inputs: { x: {} }",
                "jobs:",
                "  j:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                "      - run: |",
                ...run.split("\n").map((l) => `          ${l}`),
                "",
            ].join("\n")
        );

    it("splices an interpolation into its covering word part, which flows on like a value", () => {
        const t = dispatch('echo "${{ inputs.x }}"');
        const input = t.named("Input", "x");
        const ip = t.h.one("Interpolation");
        const p = t.path(input, t.h.all("StandardStream").find((s) => t.h.code(s).startsWith("echo"))!.id)!;
        expect(t.types(p)).toEqual([
            "Input",
            "IndexAccess",
            "Expression",
            "Interpolation",
            "Lit",
            "DblQuoted",
            "Word",
            "StandardStream",
        ]);
        expect(t.kinds(p)).toEqual([
            "value/REFERS_TO",
            "value/CONTAINS",
            "interpolate/INTERPOLATES",
            "interpolate/SPLICES",
            "value/SON",
            "value/SON",
            "value/ARGUMENT",
        ]);
        expect(p.edges[3]).toMatchObject({ channel: "command-text", certainty: "definite" });
        expect(p.nodes[3].id).toBe(ip.id);
        // The Phase 3 edge into the Script stays; the job log is where the value ends.
        const expr = t.h.one("Expression");
        expect(t.h.out(expr.id, "FLOWS_TO").map((n) => n.type)).toEqual(["Interpolation", "Script"]);
        expect(t.ends(input)).toEqual(["command-text", "log"]);
    });

    it("is never a shell variable read", () => {
        const t = dispatch('echo "${{ inputs.x }}" $X');
        expect(t.h.all("ShellVariable").map((v) => v.name)).toEqual(["X"]);
        expect(t.shell[0].free.map((r) => r.name)).toEqual(["X"]);
        const ip = t.h.one("Interpolation");
        const at = t.h.out(ip.id, "DERIVED_FROM")[0];
        expect([at.type, at.name]).toEqual(["Lit", null]);
        expect(t.graph.edges.filter((e) => e.rel === "READS" && JSON.parse(e.props!).access === at.id)).toEqual([]);
        expect(t.f.trace({ from: [ip.id] }).paths.every((p) => p.edges.every((e) => e.via !== "REACHES"))).toBe(true);
    });

    it("flows through an assignment, and not past a reassignment", () => {
        const t = dispatch('V="${{ inputs.x }}"\necho "$V"');
        const p = t.path(t.named("Input", "x"), t.read("$V"))!;
        expect(t.types(p)!.slice(3)).toEqual(["Interpolation", "Lit", "DblQuoted", "Word", "Assign", "ParamExp"]);
        expect(t.kinds(p)!.slice(3)).toEqual([
            "interpolate/SPLICES",
            "value/SON",
            "value/SON",
            "value/SON",
            "value/REACHES",
        ]);
        const k = dispatch('V="${{ inputs.x }}"\nV=safe\necho "$V"');
        expect(k.path(k.named("Input", "x"), k.read("$V"))).toBeNull();
        expect(k.ends(k.named("Input", "x"))).toEqual(["command-text", "unread-variable"]);
    });

    it("leaves an interpolation outside any value (a comment) as a command-text end", () => {
        const t = dispatch("true # ${{ inputs.x }}");
        const ip = t.h.one("Interpolation");
        expect(t.h.out(ip.id, "FLOWS_TO")).toEqual([]);
        const [p] = t.f.trace({ from: [ip.id] }).paths;
        expect(p.end.kind).toBe("command-text");
    });

    it("runs each parsed script as its ShellProcess", () => {
        const t = dispatch("echo hi");
        const script = t.h.one("Script");
        expect(t.h.out(script.id, "EXECUTES").map((n) => [n.type, t.h.props(n).kind])).toEqual([
            ["ShellProcess", "script"],
        ]);
    });
});

describe("composite actions and reusable workflows", () => {
    it("binds the calling step's environment per call site", () => {
        const t = build([
            {
                path: ACTION,
                text: [
                    "runs:",
                    "  using: composite",
                    "  steps:",
                    "    - shell: bash",
                    '      run: echo "$NAME $OTHER $GITHUB_SHA" > out.txt',
                    "",
                ].join("\n"),
            },
            {
                path: WF,
                text: job([
                    "      - uses: ./.github/actions/a",
                    "        env: { NAME: first }",
                    "      - uses: ./.github/actions/a",
                    "        env: { NAME: second, GITHUB_SHA: x }",
                ]),
            },
        ]);
        const [a, b] = t.h.all("Step", { file: WF }).map((s) => s.id);
        const [first, second] = [t.named("EnvVar", "NAME", 0), t.named("EnvVar", "NAME", 1)];
        const r = t.read("$NAME");
        expect(t.origins(r, [a])).toEqual(["constant EnvVar NAME"]);
        expect(t.path(second, r)!.edges.find((e) => e.call)).toMatchObject({ call: "enter", site: b });
        expect(t.f.trace({ to: [r], context: [a] }).paths[0].nodes[0].id).toBe(first);
        expect(t.f.trace({ to: [r], context: [b] }).paths[0].nodes[0].id).toBe(second);
        expect(t.origins(r)).toEqual(["constant EnvVar NAME", "constant EnvVar NAME"]);
        expect(t.kinds(t.path(first, r))).toEqual(["value/implicit", "value/SCOPES", "value/INHERITS"]);
        // Declared by neither caller: no origin but the action's unbound implicit input.
        expect(t.origins(t.read("$OTHER"))).toEqual(["caller ImplicitInput OTHER"]);
        // Runner variables are not taken from the caller.
        expect(t.h.all("ImplicitInput").map((n) => n.name)).toEqual(["NAME", "OTHER"]);
        expect(t.origins(t.read("$GITHUB_SHA"))).toEqual(["platform RunnerVariable GITHUB_SHA"]);
    });

    it("carries a reusable workflow's input through its job env into the run step", () => {
        const t = build([
            {
                path: ".github/workflows/callee.yml",
                text: [
                    "on:",
                    "  workflow_call:",
                    "    inputs: { x: { type: string } }",
                    "jobs:",
                    "  c:",
                    "    runs-on: ubuntu-latest",
                    "    env: { X: '${{ inputs.x }}' }",
                    "    steps:",
                    '      - run: echo "$X" >> "$GITHUB_OUTPUT"',
                    "",
                ].join("\n"),
            },
            {
                path: WF,
                text: [
                    "on:",
                    "  issues:",
                    "jobs:",
                    "  call:",
                    "    uses: ./.github/workflows/callee.yml",
                    "    with: { x: '${{ github.event.issue.title }}' }",
                    "",
                ].join("\n"),
            },
        ]);
        const title = t.h.all("ContextProperty").find((n) => n.name === "github.event.issue.title")!;
        const fw = t.h.one("FileWrite").id;
        const p = t.path(title.id, fw)!;
        expect(p).not.toBeNull();
        expect(p.end.kind).toBe("runner-file");
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.via])).toEqual([["enter", "BINDS_INPUT"]]);
        expect(p.nodes.map((n) => n.type)).toContain("EnvironmentEntry");
    });
});

describe("binding integrity", () => {
    const { graph: g, sources } = generate(`${FIXTURES}phase4`);
    const t = tools(g, sources);

    it("binds inline scripts of the phase4 repository, and the free reads of shell files where they run", () => {
        // The composite action's $NAME: its step env (inputs.name), and the summary file of the runner.
        const name = t.h.all("ParamExp").find((n) => n.file!.endsWith("action.yml") && n.name === "NAME")!;
        // From the action's input: its callers' value, and whoever else may invoke the action.
        expect(t.origins(name.id)).toEqual(["caller Input name", "caller Input x"]);
        expect(t.origins(t.h.all("ParamExp").find((n) => n.name === "GITHUB_STEP_SUMMARY")!.id)).toEqual([
            "platform RunnerVariable GITHUB_STEP_SUMMARY",
        ]);
        const v = t.h.all("ParamExp").filter((n) => n.file === ".github/workflows/build.yml" && n.name === "VAR");
        for (const r of v) expect(t.origins(r.id)).toEqual(["constant EnvVar VAR"]);
        // Into shell files (Stage 6), from outside the bash layer: only the runner's variables.
        const outside: string[] = [];
        for (const n of g.nodes.values())
            if (n.language === "bash" && !n.file!.endsWith(".yml"))
                for (const e of t.into(n.id))
                    if (g.node(e.from).language !== "bash") outside.push(`${g.node(e.from).name} ${n.file}`);
        expect(outside).toEqual(["GITHUB_OUTPUT scripts/build.sh"]);
        expect(t.h.all("EnvironmentEntry").filter((e) => t.h.props(e).ineffective)).toEqual([]);
    });

    it("connects only allowed node types", () => {
        for (const e of g.edges) {
            if (e.rel !== "FLOWS_TO") continue;
            const [a, b] = [g.node(e.from), g.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
        }
        expect(g.dangling()).toEqual([]);
    });
});
