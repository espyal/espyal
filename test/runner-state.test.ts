// Phase 5, part A: runner state (GITHUB_ENV, GITHUB_OUTPUT, GITHUB_PATH, GITHUB_STEP_SUMMARY, GITHUB_STATE). Exact paths
// from written values through RunnerResource / ResourceVersion into later reads, hard negatives (where a value must not
// arrive), precedence adjustments and determinism. Benign fixtures only: build metadata, versions, configuration.
import { describe, expect, it } from "vitest";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import { buildGraph } from "../src/generate.js";
import { records } from "../src/gha/runner/state.js";
import { ALLOWED, helpers } from "./helpers.js";

const WF = ".github/workflows/w.yml";
const ACTION = ".github/actions/meta/action.yml";

function build(files: Record<string, string>) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const r = buildGraph(sources, "x");
    const g = r.graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    /** The `i`-th node of `type` in `file` whose source text is `code`. */
    const at = (type: string, file: string, code: string, i = 0) => {
        const n = h.all(type, { file }).filter((x) => h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file} #${i}`);
        return n.id;
    };
    const path = (a: string, b: string, context: string[] = []) =>
        f.trace({ from: [a], to: [b], context }).paths[0] ?? null;
    const kinds = (p: FlowPath | null) => p && p.edges.map((e) => `${e.kind}/${e.via}`);
    const types = (p: FlowPath | null) => p && p.nodes.map((n) => n.type);
    const versions = (name?: string) => h.all("ResourceVersion").filter((v) => name === undefined || v.name === name);
    const resourceOf = (id: string) => g.node(h.props(g.node(id)).resource as string);
    return { ...r, g, h, f, at, path, kinds, types, versions, resourceOf, sources };
}
const workflow = (jobs: string[]) => [
    "on:",
    "  workflow_dispatch:",
    "    inputs:",
    "      v: {}",
    "jobs:",
    ...jobs,
    "",
];
const job = (name: string, steps: string[], extra: string[] = []) => [
    `  ${name}:`,
    "    runs-on: ubuntu-latest",
    ...extra,
    "    steps:",
    ...steps,
];
const run = (script: string, more: string[] = []) => [
    "      - run: |",
    ...script.split("\n").map((l) => `          ${l}`),
    ...more,
];
const wf = (...steps: string[][]) => workflow(job("j", steps.flat())).join("\n");

describe("GITHUB_ENV across the steps of a job", () => {
    const t = build({
        [WF]: wf(
            run('echo "BUILD_ID=$(date +%s)" >> "$GITHUB_ENV"\necho "$BUILD_ID" > same-step.txt'),
            run("echo compiling"),
            run('echo "$BUILD_ID" > later.txt'),
            run('echo "$BUILD_ID" > own.txt', ["        env:", "          BUILD_ID: fixed"]),
            run("BUILD_ID=local"),
            run('echo "${{ env.BUILD_ID }}"')
        ),
    });
    const value = t.at("CmdSubst", WF, "$(date +%s)");
    const read = (i: number) => t.at("ParamExp", WF, "$BUILD_ID", i);

    it("flows from the record written in step 1 to the read in step 3: RECORD -> version -> STATE", () => {
        const p = t.path(value, read(1))!;
        expect(t.types(p)).toEqual(["CmdSubst", "ResourceVersion", "ParamExp"]);
        expect(t.kinds(p)).toEqual(["value/RECORD", "value/STATE"]);
        expect(p.certainty).toBe("definite");
        expect(p.edges[0]).toMatchObject({ channel: "GITHUB_ENV" });
        const [v] = t.versions("BUILD_ID");
        expect(t.h.props(v)).toMatchObject({ certainty: "definite", content: "known", format: "line" });
        expect(t.h.props(t.resourceOf(v.id))).toEqual({ kind: "env", scope: t.h.one("Job").id });
    });

    it("is not visible in the step that writes it, nor where the step's own env sets the name", () => {
        expect(t.path(value, read(0))).toBeNull();
        expect(t.path(value, read(2))).toBeNull();
        // Only the step's own entry (Phase 4) flows into it.
        const into = t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === read(2));
        expect(into.map((e) => t.g.node(e.from).type)).toEqual(["EnvironmentEntry"]);
    });

    it("reaches ${{ env.BUILD_ID }} of a later step (a Phase 2 runtime reference)", () => {
        const ref = t.h.all("IndexAccess").find((n) => t.h.code(n) === "env.BUILD_ID")!.id;
        expect(t.g.out(ref, "REFERS_TO").map((e) => JSON.parse(e.props!).resolution)).toEqual(["runtime"]);
        const p = t.path(value, ref)!;
        expect(t.kinds(p)).toEqual(["value/RECORD", "value/STATE"]);
        const expr = t.h.all("Expression").find((x) => x.value === "env.BUILD_ID")!;
        expect(t.h.out(expr.id, "READS").map((n) => n.type)).toEqual(["ResourceVersion"]);
    });

    it("does not carry a process-local shell assignment to a later step", () => {
        const local = t.at("Assign", WF, "BUILD_ID=local");
        for (const r of [read(1), read(2)]) expect(t.path(local, r)).toBeNull();
        expect(t.versions("BUILD_ID")).toHaveLength(1);
    });

    it("records provenance: the FileWrite WRITES the version, the resource DECLARES it, READS from the command", () => {
        const [v] = t.versions("BUILD_ID");
        const fw = t.at("FileWrite", WF, '>> "$GITHUB_ENV"');
        expect(t.h.into(v.id, "WRITES").map((n) => n.id)).toEqual([fw]);
        expect(t.h.into(v.id, "DECLARES").map((n) => n.type)).toEqual(["RunnerResource"]);
        expect(t.h.into(v.id, "READS").map((n) => [n.type, n.name ?? n.value])).toEqual([
            ["ShellCommand", "echo"],
            ["Expression", "env.BUILD_ID"],
        ]);
        expect(t.g.out(v.id, "DERIVED_FROM")).toEqual([]);
        expect([v.layer, v.language, v.file, v.line]).toEqual(["state", "github-actions", WF, t.g.node(fw).line]);
        expect(t.h.props(v)).toMatchObject({ operation: fw, after: t.h.all("Step")[0].id, order: 0 });
    });
});

describe("precedence, lifecycle and kills", () => {
    it("lets GITHUB_ENV beat job env: the job's value becomes possible, the record's reaches", () => {
        const t = build({
            [WF]: workflow(
                job(
                    "j",
                    [
                        ...run('echo "CHANNEL=beta" >> "$GITHUB_ENV"'),
                        ...run('echo "$CHANNEL"'),
                        ...run("echo ${{ env.CHANNEL }}"),
                    ],
                    ["    env:", "      CHANNEL: stable"]
                )
            ).join("\n"),
        });
        const read = t.at("ParamExp", WF, "$CHANNEL");
        const into = t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === read);
        expect(
            into.map((e) => [t.g.node(e.from).type, JSON.parse(e.props!).certainty, JSON.parse(e.props!).via])
        ).toEqual([
            ["EnvironmentEntry", "possible", "INHERITS"],
            ["ResourceVersion", "definite", "STATE"],
        ]);
        // ${{ env.CHANNEL }} resolves to the job's EnvVar (Phase 2), now only possibly its value.
        const ref = t.h.all("IndexAccess").find((n) => t.h.code(n) === "env.CHANNEL")!.id;
        const refInto = t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === ref);
        expect(refInto.map((e) => [t.g.node(e.from).type, JSON.parse(e.props!).certainty])).toEqual([
            ["EnvVar", "possible"],
            ["ResourceVersion", "definite"],
        ]);
    });

    it("makes a conditional step's version conditional, and an unconditional later write kills an earlier one", () => {
        const t = build({
            [WF]: wf(
                run('echo "TAG=v$(date +%Y)" >> "$GITHUB_ENV"'),
                run('echo "TAG=nightly-$(date +%j)" >> "$GITHUB_ENV"', ["        if: github.event_name == 'schedule'"]),
                run('echo "$TAG" > a.txt'),
                run('echo "TAG=release-$(git describe)" >> "$GITHUB_ENV"'),
                run('echo "$TAG" > b.txt')
            ),
        });
        const [first, cond, last] = t.versions("TAG");
        expect([first, cond, last].map((v) => t.h.props(v).certainty)).toEqual(["definite", "conditional", "definite"]);
        const [a, b] = [t.at("ParamExp", WF, "$TAG", 0), t.at("ParamExp", WF, "$TAG", 1)];
        const into = (r: string) =>
            t.g.edges
                .filter((e) => e.rel === "FLOWS_TO" && e.to === r)
                .map((e) => [e.from, JSON.parse(e.props!).certainty]);
        expect(into(a)).toEqual([
            [first.id, "possible"],
            [cond.id, "possible"],
        ]);
        // The step-4 record overwrites both: they never reach the step-5 read (hard negative).
        expect(into(b)).toEqual([[last.id, "definite"]]);
        expect(t.path(t.at("CmdSubst", WF, "$(date +%Y)"), b)).toBeNull();
        // State order of the resource.
        expect(t.h.out(first.id, "PRECEDES").map((n) => n.id)).toEqual([cond.id]);
        expect(t.h.out(cond.id, "PRECEDES").map((n) => n.id)).toEqual([last.id]);
    });

    it("never crosses into another job", () => {
        const t = build({
            [WF]: workflow([
                ...job("a", run('echo "BUILD_ID=$(date +%s)" >> "$GITHUB_ENV"\necho "$BUILD_ID"')),
                ...job("b", run('echo "$BUILD_ID"'), ["    needs: a"]),
            ]).join("\n"),
        });
        const value = t.at("CmdSubst", WF, "$(date +%s)");
        for (const i of [0, 1]) expect(t.path(value, t.at("ParamExp", WF, "$BUILD_ID", i))).toBeNull();
    });

    it("drops NODE_OPTIONS and reaches no read of it", () => {
        const t = build({
            [WF]: wf(
                run('echo "NODE_OPTIONS=--max-old-space-size=$MEM" >> "$GITHUB_ENV"'),
                run('echo "$NODE_OPTIONS"')
            ),
        });
        const [v] = t.versions("NODE_OPTIONS");
        expect(t.h.props(v)).toMatchObject({
            dropped: true,
            reason: "NODE_OPTIONS cannot be set through GITHUB_ENV (runner block list)",
        });
        expect(t.g.out(v.id, "FLOWS_TO")).toEqual([]);
        expect(t.f.trace({ from: [t.at("ParamExp", WF, "$MEM")] }).paths.map((p) => p.end.kind)).toContain(
            "dropped-record"
        );
    });
});

describe("record structure", () => {
    it("parses a heredoc record with a static delimiter, and keeps an unknown-name record for dynamic text", () => {
        const t = build({
            [WF]: wf(
                run(
                    'NOTES=$(git log -1 --format=%s)\n{\n  echo "NOTES<<EOF"\n  echo "$NOTES"\n  echo "EOF"\n} >> "$GITHUB_ENV"'
                ),
                run('echo "$NOTES" > notes.txt')
            ),
        });
        const [v] = t.versions("NOTES");
        expect(t.h.props(v)).toMatchObject({
            format: "heredoc",
            delimiter: "EOF",
            content: "known",
            certainty: "definite",
        });
        const p = t.path(t.at("Assign", WF, "NOTES=$(git log -1 --format=%s)"), t.at("ParamExp", WF, "$NOTES", 1))!;
        expect(t.kinds(p)).toEqual(["value/REACHES", "value/RECORD", "value/STATE"]);
        // $NOTES may contain any line, the delimiter included: a record without a name, read by nothing.
        const unknown = t.versions().find((x) => x.name === null)!;
        expect(t.h.props(t.resourceOf(unknown.id))).toMatchObject({ kind: "env", symbolic: true });
        expect(t.h.props(unknown)).toMatchObject({ content: "unknown", certainty: "possible" });
        expect(t.g.out(unknown.id, "FLOWS_TO")).toEqual([]);
    });

    it("gives a dynamic delimiter a possible value and a dynamic line start only an unknown-name record", () => {
        const t = build({
            [WF]: wf(
                run(
                    'echo "CONFIG<<$DELIM" >> "$GITHUB_ENV"\necho "mode=fast" >> "$GITHUB_ENV"\necho "$DELIM" >> "$GITHUB_ENV"'
                ),
                run('echo "$SETTING" >> "$GITHUB_ENV"'),
                run('echo "$CONFIG $NAME" > out.txt')
            ),
        });
        const [cfg] = t.versions("CONFIG");
        expect(t.h.props(cfg)).toMatchObject({ format: "heredoc", certainty: "possible", content: "unknown" });
        expect(t.h.props(cfg).delimiter).toBeUndefined();
        // The second step's whole line is dynamic: no named version at all, nothing reaches the named reads.
        const second = t.versions().filter((x) => t.h.props(x).after === t.h.all("Step")[1].id);
        expect(second.map((x) => x.name)).toEqual([null]);
        const setting = t.at("ParamExp", WF, "$SETTING");
        expect(t.path(setting, t.at("ParamExp", WF, "$NAME"))).toBeNull();
        expect(t.path(setting, t.at("ParamExp", WF, "$CONFIG"))).toBeNull();
        expect(t.f.trace({ from: [setting] }).paths.map((p) => p.end.kind)).toContain("unknown-record");
    });

    it("keeps the name of a record whose value is a ${{ }} expression", () => {
        const t = build({
            [WF]: wf(run('echo "RELEASE=${{ inputs.v }}" >> "$GITHUB_ENV"'), run('echo "$RELEASE" > r.txt')),
        });
        const p = t.path(t.h.one("Input", { name: "v" }).id, t.at("ParamExp", WF, "$RELEASE"))!;
        expect(t.types(p)).toEqual([
            "Input",
            "IndexAccess",
            "Expression",
            "Interpolation",
            "Lit",
            "ResourceVersion",
            "ParamExp",
        ]);
    });
});

describe("step outputs", () => {
    const t = build({
        [WF]: workflow(
            job(
                "j",
                [
                    "      - id: s",
                    "        run: |",
                    "          V=1.2.3",
                    '          echo "version=$V" >> "$GITHUB_OUTPUT"',
                    '          echo "built=yes" >> "$GITHUB_OUTPUT"',
                    ...run('echo "version=$V" >> "$GITHUB_OUTPUT"'),
                    ...run('echo "${{ steps.s.outputs.version }}"'),
                ],
                ["    outputs:", "      version: ${{ steps.s.outputs.version }}"]
            )
        ).join("\n"),
    });
    const value = t.at("Assign", WF, "V=1.2.3");

    it("writes the record of a step with an id into its CallOutput, read by steps.s.outputs and the job output", () => {
        const out = t.h.one("Output", { name: "version" }).id;
        const p = t.path(value, out)!;
        expect(t.types(p)).toEqual(["Assign", "ParamExp", "CallOutput", "IndexAccess", "Expression", "Output"]);
        expect(t.kinds(p)?.slice(0, 2)).toEqual(["value/REACHES", "value/RECORD"]);
        const co = t.g.node(p.nodes[2].id);
        // Any text $V brings may start other records: the step also has unknown writers.
        expect(t.h.props(co)).toEqual({ provider: "command", opaque: false, unknownWriters: true });
        const ref = t.h.all("IndexAccess").filter((n) => t.h.code(n) === "steps.s.outputs.version")[1].id;
        expect(t.path(value, ref)).not.toBeNull();
    });

    it("creates the CallOutput of an output nobody references", () => {
        const built = t.h.all("CallOutput").find((n) => n.name === "built")!;
        expect(t.h.props(built)).toEqual({ provider: "command", opaque: false, unknownWriters: true });
        expect(t.h.into(built.id, "DECLARES").map((n) => n.type)).toEqual(["Step"]);
        expect(t.f.boundary(built.id, "forward").kind).toBe("unreferenced-output");
    });

    it("drops the outputs of a step without an id", () => {
        const dropped = t.versions("version");
        expect(dropped.map((v) => t.h.props(v))).toEqual([
            expect.objectContaining({ dropped: true, reason: "step has no id: its outputs are dropped" }),
        ]);
        expect(t.h.props(t.resourceOf(dropped[0].id))).toEqual({ kind: "output", scope: t.h.all("Step")[1].id });
    });
});

describe("composite actions and reusable workflows", () => {
    const t = build({
        [WF]: workflow([
            ...job("a", [
                "      - uses: ./.github/actions/meta",
                "        with:",
                "          channel: alpha",
                ...run('echo "$META" > a.txt'),
            ]),
            ...job("b", [
                "      - uses: ./.github/actions/meta",
                "        with:",
                "          channel: beta",
                ...run('echo "$META" > b.txt'),
            ]),
        ]).join("\n"),
        [ACTION]: [
            "name: meta",
            "inputs:",
            "  channel: {}",
            "runs:",
            "  using: composite",
            "  steps:",
            "    - shell: bash",
            '      run: echo "META=${{ inputs.channel }}" >> "$GITHUB_ENV"',
            "    - shell: bash",
            '      run: echo "$META" > inner.txt',
            "",
        ].join("\n"),
    });
    const arg = (v: string) => t.h.all("Argument").find((a) => t.h.code(a).includes(v))!.id;
    const read = (file: string, out: string) =>
        t.h
            .all("ParamExp", { file })
            .find(
                (n) =>
                    t.h.code(t.g.node(n.id)) === "$META" &&
                    t.h.code(t.h.all("Redirect", { file }).find((r) => r.line === n.line)!).includes(out)
            )!.id;

    it("reaches the later inner step and the caller's later step, on return from the calling step", () => {
        const inner = read(ACTION, "inner.txt");
        const [v] = t.versions("META");
        expect(t.h.props(t.resourceOf(v.id))).toEqual({ kind: "env", scope: t.h.one("Action").id });
        expect(t.g.edges.some((e) => e.rel === "FLOWS_TO" && e.from === v.id && e.to === inner)).toBe(true);
        const p = t.path(arg("alpha"), read(WF, "a.txt"))!;
        const calls = p.edges.filter((e) => e.call).map((e) => [e.call, e.via, t.g.node(e.site as string).type]);
        expect(calls).toEqual([
            ["enter", "BINDS_INPUT", "Step"],
            ["exit", "STATE", "Step"],
        ]);
        expect(p.edges[0].site).toBe(p.edges.find((e) => e.call === "exit")!.site);
    });

    it("isolates the two invocations: job b never sees job a's value", () => {
        expect(t.path(arg("alpha"), read(WF, "b.txt"))).toBeNull();
        expect(t.path(arg("beta"), read(WF, "a.txt"))).toBeNull();
        expect(t.path(arg("beta"), read(WF, "b.txt"))).not.toBeNull();
    });

    it("passes the caller job's version into the action through its implicit env input", () => {
        const c = build({
            [WF]: wf(run('echo "META=$(date +%F)" >> "$GITHUB_ENV"'), ["      - uses: ./.github/actions/meta"]),
            [ACTION]: [
                "name: meta",
                "runs:",
                "  using: composite",
                "  steps:",
                "    - shell: bash",
                '      run: echo "$META" > inner.txt',
                "",
            ].join("\n"),
        });
        const p = c.path(c.at("CmdSubst", WF, "$(date +%F)"), c.at("ParamExp", ACTION, "$META"))!;
        expect(c.types(p)).toEqual(["CmdSubst", "ResourceVersion", "ImplicitInput", "EnvironmentEntry", "ParamExp"]);
        expect(p.edges[1]).toMatchObject({ via: "STATE", call: "enter", site: c.h.all("Step")[1].id });
    });

    it("does not cross a reusable workflow call in either direction", () => {
        const r = build({
            [WF]: workflow([
                ...job("w", run('echo "STAMP=$(date +%s)" >> "$GITHUB_ENV"')),
                "  call:",
                "    needs: w",
                "    uses: ./.github/workflows/r.yml",
                ...job("after", run('echo "$STAMP" > caller.txt'), ["    needs: call"]),
            ]).join("\n"),
            ".github/workflows/r.yml": workflow(
                job("inner", run('echo "$STAMP" > callee.txt\necho "STAMP=$(date +%j)" >> "$GITHUB_ENV"'))
            )
                .join("\n")
                .replace("workflow_dispatch", "workflow_call"),
        });
        const caller = r.at("CmdSubst", WF, "$(date +%s)");
        const callee = r.at("CmdSubst", ".github/workflows/r.yml", "$(date +%j)");
        const [inCallee, inCaller] = [
            r.at("ParamExp", ".github/workflows/r.yml", "$STAMP"),
            r.at("ParamExp", WF, "$STAMP"),
        ];
        for (const [a, b] of [
            [caller, inCallee],
            [callee, inCaller],
            [caller, inCaller],
        ])
            expect(r.path(a, b)).toBeNull();
    });
});

describe("other runner files", () => {
    const t = build({
        [WF]: wf(
            run(
                [
                    'echo "$HOME/.local/bin" >> "$GITHUB_PATH"',
                    'echo "/opt/tools/bin" >> "$GITHUB_PATH"',
                    'echo "### Build $(date +%F)" >> "$GITHUB_STEP_SUMMARY"',
                    'echo "started=$(date +%s)" >> "$GITHUB_STATE"',
                ].join("\n")
            ),
            run('echo "$PATH $started $STATE_started"')
        ),
    });

    it("versions PATH entries, the step summary and saved state, which no step reads", () => {
        const by = (kind: string) =>
            t
                .versions()
                .filter((v) => t.h.props(t.resourceOf(v.id)).kind === kind)
                .map((v) => [v.name, t.h.props(v).content]);
        expect(by("path")).toEqual([
            [null, "unknown"],
            ["/opt/tools/bin", "known"],
        ]);
        expect(by("summary")).toEqual([["GITHUB_STEP_SUMMARY", "unknown"]]);
        expect(by("state")).toEqual([
            ["started", "known"],
            [null, "unknown"],
        ]);
        const state = t.versions("started")[0];
        expect(t.h.props(state).reason).toBe(
            "STATE_started is visible only to the same action's pre/post (not modelled)"
        );
        expect(t.h.props(t.resourceOf(state.id)).scope).toBe(t.h.all("Step")[0].id);
        for (const v of t.versions()) expect(t.g.out(v.id, "FLOWS_TO")).toEqual([]);
        expect(t.f.boundary(t.versions("GITHUB_STEP_SUMMARY")[0].id, "forward").kind).toBe("job-summary");
        expect(t.f.boundary(t.versions("/opt/tools/bin")[0].id, "forward").kind).toBe("path-entry");
    });
});

describe("runner state graph integrity", () => {
    const files = {
        [WF]: wf(
            run('echo "BUILD_ID=$(date +%s)" >> "$GITHUB_ENV"\necho "v=${{ inputs.v }}" >> "$GITHUB_OUTPUT"'),
            run('echo "$BUILD_ID"\nprintf "%s=%s\\n" A "$BUILD_ID" >> "$GITHUB_ENV"'),
            run('echo "${{ env.A }}"')
        ),
    };
    const t = build(files);

    it("builds the same graph twice and from reversed sources", () => {
        const again = buildGraph(t.sources, "x").graph;
        expect([...again.nodes.keys()]).toEqual([...t.g.nodes.keys()]);
        expect(again.edges).toEqual(t.g.edges);
        const sig = (g: typeof t.g) =>
            g.edges
                .filter((e) => !e.from.startsWith("Repository_"))
                .map((e) => JSON.stringify(e))
                .sort();
        expect(sig(buildGraph([...t.sources].reverse(), "x").graph)).toEqual(sig(t.g));
    });

    it("connects only allowed node types, with kind, certainty and via, and no dangling edges", () => {
        expect(t.g.dangling()).toEqual([]);
        for (const e of t.g.edges.filter((x) => x.rel === "FLOWS_TO")) {
            const [a, b] = [t.g.node(e.from), t.g.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
            const p = JSON.parse(e.props!);
            expect(p.kind && p.certainty && p.via).toBeTruthy();
        }
        // printf with a static format: a structured record A, read through ${{ env.A }}.
        const ref = t.h.all("IndexAccess").find((n) => t.h.code(n) === "env.A")!.id;
        expect(t.kinds(t.path(t.at("CmdSubst", WF, "$(date +%s)"), ref))).toEqual([
            "value/RECORD",
            "value/STATE",
            "value/RECORD",
            "value/STATE",
        ]);
        const [a] = t.versions("A");
        expect(t.h.props(a)).toMatchObject({ format: "line", content: "known", certainty: "definite" });
    });
});

describe("env-file records with a dynamic heredoc delimiter", () => {
    it("closes the record at a later line repeating the delimiter's values, not at the first static line", () => {
        const recs = records([
            { text: "a<<" },
            { value: "d" },
            { text: "\n" },
            { value: "v" },
            { text: "\nstatic\n" },
            { value: "d" },
            { text: "\nb=1\n" },
        ]);
        expect(recs[0]).toMatchObject({ name: "a", known: true });
        expect(recs[0].possible).toBeUndefined();
        expect(recs[0].value).toEqual([{ value: "v" }, { text: "\n" }, { text: "static" }]);
        expect(recs[1]).toMatchObject({ name: "b", known: true, format: "line" });
        // Another value on the closing line (a different variable read): the next static line may close it.
        const other = records([
            { text: "a<<" },
            { value: "d" },
            { text: "\nstatic\n" },
            { value: "e" },
            { text: "\n" },
        ]);
        expect(other[0]).toMatchObject({ name: "a", known: false, possible: true });
    });
});
