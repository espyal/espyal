// Phase 5 review fixes: one describe per finding (B1-B6, I1-I4, I8, I9). Exact paths and certainties, hard negatives.
// Benign fixtures only: build ids, versions, generated text.
import { describe, expect, it } from "vitest";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import { buildGraph } from "../src/generate.js";
import { ALLOWED, helpers } from "./helpers.js";

const WF = ".github/workflows/w.yml";
const ACTION = ".github/actions/meta/action.yml";

function build(files: Record<string, string>) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const g = buildGraph(sources, "x").graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const at = (type: string, file: string, code: string, i = 0) => {
        const n = h.all(type, { file }).filter((x) => h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file} #${i}`);
        return n.id;
    };
    const path = (a: string, b: string) => f.trace({ from: [a], to: [b] }).paths[0] ?? null;
    const types = (p: FlowPath | null) => p && p.nodes.map((n) => n.type);
    const versions = (name?: string) => h.all("ResourceVersion").filter((v) => name === undefined || v.name === name);
    /** The FLOWS_TO edges into `id`: [source type, certainty]. */
    const into = (id: string) =>
        g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.to === id)
            .map((e) => [g.node(e.from).type, JSON.parse(e.props!).certainty]);
    return { sources, g, h, f, at, path, types, versions, into };
}
const workflow = (jobs: string[]) => ["on: workflow_dispatch", "jobs:", ...jobs, ""].join("\n");
const job = (name: string, steps: string[][]) => [
    `  ${name}:`,
    "    runs-on: ubuntu-latest",
    "    steps:",
    ...steps.flat(),
];
const run = (script: string, more: string[] = []) => [
    "      - run: |",
    ...script.split("\n").map((l) => `          ${l}`),
    ...more,
];
const wf = (...steps: string[][]) => workflow(job("j", steps));
const uses = (more: string[] = []) => ["      - uses: ./.github/actions/meta", ...more];
const action = (...steps: string[]) =>
    ["name: meta", "inputs:", "  v: {}", "runs:", "  using: composite", "  steps:", ...steps, ""].join("\n");
const inner = (script: string) => ["    - shell: bash", `      run: ${script}`].join("\n");

describe("B1: one version per invocation chain (no duplicate ids)", () => {
    it("builds a composite action that runs a shell file, called twice in one job, each call its own version", () => {
        const t = build({
            [WF]: wf(uses(["        with:", "          v: alpha"]), uses(["        with:", "          v: beta"])),
            [ACTION]: action(inner('bash "$GITHUB_ACTION_PATH/w.sh" "${{ inputs.v }}"')),
            ".github/actions/meta/w.sh": '#!/bin/bash\necho "$1" > stamp.txt\ncat "$1"\n',
        });
        expect(t.versions("stamp.txt")).toHaveLength(2);
        expect(t.g.dangling()).toEqual([]);
        // The write leaves both invocations at once: the calling step and the shell command, outermost first.
        const calls = t.h.all("Step", { file: WF }).map((s) => s.id);
        const bash = t.h.one("ShellCommand", { file: ACTION }).id;
        const write = t.at("FileWrite", ".github/actions/meta/w.sh", "> stamp.txt");
        expect(
            t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.from === write).map((e) => JSON.parse(e.props!).sites)
        ).toEqual([
            [calls[0], bash],
            [calls[1], bash],
        ]);
    });

    it("builds a shell file reached through two chains that end at the same command", () => {
        const t = build({
            [WF]: wf(run("bash scripts/a.sh")),
            "scripts/a.sh": "#!/bin/bash\nbash scripts/b.sh\nbash scripts/b.sh\n",
            "scripts/b.sh": "#!/bin/bash\nbash scripts/c.sh\n",
            "scripts/c.sh": '#!/bin/bash\necho "$(date +%s)" > build-id.txt\necho "BUILD=1" >> "$GITHUB_ENV"\n',
        });
        expect(t.versions("build-id.txt")).toHaveLength(2);
        expect(t.versions("BUILD")).toHaveLength(2);
    });

    it("returns a value written two invocations deep to the caller's later step with an empty call string", () => {
        const t = build({
            [WF]: wf(uses(["        with:", "          v: ${{ github.run_id }}"]), run("cat stamp.txt > copy.txt")),
            [ACTION]: action(inner('bash "$GITHUB_ACTION_PATH/w.sh" "${{ inputs.v }}"')),
            ".github/actions/meta/w.sh": '#!/bin/bash\necho "$1" > stamp.txt\n',
        });
        const p = t.path(t.h.one("Argument").id, t.at("FileRead", WF, "stamp.txt"))!;
        expect(p.nodes.at(-1)!.context).toEqual([]);
        expect(p.edges.filter((e) => e.call).map((e) => e.call)).toEqual(["enter", "enter", "exit"]);
    });
});

describe("B2: a step's writes to a runner file are parsed as one text", () => {
    it("reads a heredoc written by three echo commands, the value flowing from the middle one", () => {
        const t = build({
            [WF]: wf(
                run(
                    'NOTES=$(git log -1 --format=%B)\necho "NOTES<<EOF" >> "$GITHUB_ENV"\necho "$NOTES" >> "$GITHUB_ENV"\necho "EOF" >> "$GITHUB_ENV"'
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
        const p = t.path(t.at("CmdSubst", WF, "$(git log -1 --format=%B)"), t.at("ParamExp", WF, "$NOTES", 1))!;
        expect(t.types(p)?.slice(-3)).toEqual(["ParamExp", "ResourceVersion", "ParamExp"]);
        expect(p.certainty).toBe("definite");
        // Every operation of the record WRITES its version.
        expect(t.g.edges.filter((e) => e.rel === "WRITES" && e.to === v.id)).toHaveLength(3);
        expect(t.f.trace({ to: [v.id] }).paths.map((x) => x.end.kind)).not.toContain("constant");
    });

    it("joins `echo -n NAME=` with the next write's text, and makes a conditional writer's record possible", () => {
        const t = build({
            [WF]: wf(
                run(
                    'echo -n "BUILD_ID=" >> "$GITHUB_ENV"\necho "$(date +%s)" >> "$GITHUB_ENV"\nif [ -f x ]; then echo "MODE=fast" >> "$GITHUB_ENV"; fi'
                ),
                run('echo "$BUILD_ID $MODE"')
            ),
        });
        expect(t.into(t.versions("BUILD_ID")[0].id)).toEqual([["CmdSubst", "definite"]]);
        expect(t.h.props(t.versions("BUILD_ID")[0])).toMatchObject({ certainty: "definite", format: "line" });
        expect(t.h.props(t.versions("MODE")[0]).certainty).toBe("possible");
    });

    it("never calls a record of unknown content literal text, and makes an unclosed heredoc possible", () => {
        const t = build({
            [WF]: wf(
                run(
                    'echo "TAG<<EOF" >> "$GITHUB_ENV"\necho -n "$(git describe)" >> "$GITHUB_ENV"\necho "EOF" >> "$GITHUB_ENV"'
                )
            ),
        });
        const [v] = t.versions("TAG");
        expect(t.h.props(v)).toMatchObject({ content: "unknown", certainty: "possible" });
        t.g.edges = t.g.edges.filter((e) => !(e.rel === "FLOWS_TO" && e.to === v.id));
        const g = FlowGraph.fromGraph(t.g);
        expect(g.boundary(v.id, "backward")).toEqual({
            kind: "runner-state",
            detail: "TAG: content not known statically",
        });
    });
});

describe("B3: an unconditional truncating write discards the step's earlier records", () => {
    it("drops the records written before `>` (GITHUB_ENV, GITHUB_OUTPUT, GITHUB_PATH, summary)", () => {
        const t = build({
            [WF]: wf(
                run(
                    [
                        'echo "OLD=$(date +%s)" >> "$GITHUB_ENV"',
                        'echo "NEW=$(date +%j)" > "$GITHUB_ENV"',
                        'echo "v=$(date +%s)" >> "$GITHUB_OUTPUT"',
                        'echo "w=1" > "$GITHUB_OUTPUT"',
                        'echo "/opt/old" >> "$GITHUB_PATH"',
                        'echo "/opt/new" > "$GITHUB_PATH"',
                        'echo "draft" >> "$GITHUB_STEP_SUMMARY"',
                        'echo "final" > "$GITHUB_STEP_SUMMARY"',
                    ].join("\n"),
                    ["        id: s"]
                ),
                run('echo "$OLD $NEW ${{ steps.s.outputs.v }}"')
            ),
        });
        expect(t.h.props(t.versions("OLD")[0])).toMatchObject({ dropped: true, certainty: "possible" });
        expect(t.g.out(t.versions("OLD")[0].id, "FLOWS_TO")).toEqual([]);
        expect(t.h.props(t.versions("NEW")[0])).toMatchObject({ certainty: "definite" });
        expect(t.h.props(t.versions("/opt/old")[0]).dropped).toBe(true);
        expect(t.h.props(t.versions("/opt/new")[0]).dropped).toBeUndefined();
        expect(t.versions("GITHUB_STEP_SUMMARY").map((v) => t.h.props(v).dropped ?? false)).toEqual([true, false]);
        // Hard negative: the discarded output record never reaches steps.s.outputs.v.
        expect(t.path(t.at("CmdSubst", WF, "$(date +%s)", 1), t.at("IndexAccess", WF, "steps.s.outputs.v"))).toBeNull();
    });
});

describe("B4: certainty after exit and for steps that run after a failure", () => {
    it("makes a write after a reachable top-level exit conditional: the earlier version still reaches", () => {
        for (const guard of ["[ -f skip ] && exit 0", "if [ -f skip ]; then\n  exit 0\nfi"]) {
            const t = build({
                [WF]: wf(
                    run('echo "BUILD_ID=$(date +%s)" >> "$GITHUB_ENV"'),
                    run(`${guard}\necho "BUILD_ID=$(date +%j)" >> "$GITHUB_ENV"`),
                    run('echo "$BUILD_ID" > id.txt')
                ),
            });
            expect(t.into(t.at("ParamExp", WF, "$BUILD_ID"))).toEqual([
                ["ResourceVersion", "possible"],
                ["ResourceVersion", "possible"],
            ]);
        }
    });

    it("keeps an exit in a function body or a subshell from affecting later writes", () => {
        const t = build({
            [WF]: wf(
                run('echo "BUILD_ID=$(date +%s)" >> "$GITHUB_ENV"'),
                run('die() { exit 1; }\n( exit 0 )\necho "BUILD_ID=$(date +%j)" >> "$GITHUB_ENV"'),
                run('echo "$BUILD_ID" > id.txt')
            ),
        });
        expect(t.into(t.at("ParamExp", WF, "$BUILD_ID"))).toEqual([["ResourceVersion", "definite"]]);
    });

    it("lets a step with always() / failure() see versions a later step's write would have replaced (env and files)", () => {
        const steps = (cond: string[]) => [
            run('echo "BUILD_ID=$(date +%s)" >> "$GITHUB_ENV"\necho "$(date +%s)" > id.txt'),
            run("make build"),
            run('echo "BUILD_ID=$(date +%j)" >> "$GITHUB_ENV"\necho "$(date +%j)" > id.txt'),
            run('echo "$BUILD_ID" > report.txt\ncat id.txt', cond),
        ];
        const always = build({ [WF]: wf(...steps(["        if: always()"])) });
        expect(always.into(always.at("ParamExp", WF, "$BUILD_ID"))).toEqual([
            ["ResourceVersion", "possible"],
            ["ResourceVersion", "possible"],
        ]);
        expect(always.into(always.at("FileRead", WF, "id.txt"))).toEqual([
            ["ResourceVersion", "possible"],
            ["ResourceVersion", "possible"],
        ]);
        // Hard negative: without always() the later write replaces the earlier version.
        const plain = build({ [WF]: wf(...steps([])) });
        expect(plain.into(plain.at("ParamExp", WF, "$BUILD_ID"))).toEqual([["ResourceVersion", "definite"]]);
        expect(plain.into(plain.at("FileRead", WF, "id.txt"))).toEqual([["ResourceVersion", "definite"]]);
    });
});

describe("B5: artifact order uses the calling step of a composite action", () => {
    it("never lets an earlier download read an artifact a later composite step uploads", () => {
        const t = build({
            [WF]: wf(["      - uses: actions/download-artifact@v4", "        with:", "          name: dist"], uses(), [
                "      - uses: actions/download-artifact@v4",
                "        with:",
                "          name: dist",
            ]),
            [ACTION]: action(
                ["    - uses: actions/upload-artifact@v4", "      with:", "        name: dist"].join("\n")
            ),
        });
        const [v] = t.versions("dist");
        const steps = t.h.all("Step", { file: WF });
        expect(t.g.edges.filter((e) => e.rel === "READS" && e.to === v.id).map((e) => e.from)).toEqual([steps[2].id]);
    });
});

describe("B6: a composite action's GITHUB_ENV writes become job state after the calling step", () => {
    const t = build({
        [WF]: wf(
            uses(["        with:", "          v: ${{ github.run_number }}"]),
            uses(["        with:", "          v: fixed"]),
            run('echo "$BUILD" > after.txt')
        ),
        [ACTION]: action(inner('echo "$BUILD" > seen.txt'), inner('echo "BUILD=${{ inputs.v }}" >> "$GITHUB_ENV"')),
    });
    const first = t.h.all("Argument").find((a) => t.h.code(a).includes("run_number"))!.id;
    const second = t.h.all("Argument").find((a) => t.h.code(a).includes("fixed"))!.id;

    it("makes one job version per invocation, fed on return from its calling step", () => {
        const job = t.versions("BUILD").filter((v) => t.h.props(v).exported);
        const steps = t.h.all("Step", { file: WF }).map((s) => s.id);
        expect(job.map((v) => t.h.props(v).after)).toEqual(steps.slice(0, 2));
        for (const [i, v] of job.entries())
            expect(
                t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === v.id).map((e) => JSON.parse(e.props!))
            ).toEqual([
                {
                    kind: "value",
                    certainty: "definite",
                    via: "STATE",
                    channel: "environment",
                    call: "exit",
                    site: steps[i],
                },
            ]);
    });

    it("re-enters the second invocation at its calling step with the first invocation's value", () => {
        const p = t.path(first, t.at("ParamExp", ACTION, "$BUILD"))!;
        expect(p.edges.filter((e) => e.call).map((e) => e.call)).toEqual(["enter", "exit", "enter"]);
        expect(p.nodes.at(-1)!.context).toEqual([t.h.all("Step", { file: WF })[1].id]);
    });

    it("reaches the caller's later step from the last invocation only (hard negative: the first is replaced)", () => {
        expect(t.path(second, t.at("ParamExp", WF, "$BUILD"))).not.toBeNull();
        expect(t.path(first, t.at("ParamExp", WF, "$BUILD"))).toBeNull();
    });

    it("keeps a shell file's read of the job's earlier versions", () => {
        const s = build({
            [WF]: wf(run('echo "BUILD=$(date +%s)" >> "$GITHUB_ENV"'), uses(), run("bash scripts/r.sh")),
            [ACTION]: action(inner('echo "OTHER=1" >> "$GITHUB_ENV"')),
            "scripts/r.sh": '#!/bin/bash\necho "$BUILD" > r.txt\n',
        });
        expect(s.path(s.at("CmdSubst", WF, "$(date +%s)"), s.at("ParamExp", "scripts/r.sh", "$BUILD"))?.certainty).toBe(
            "definite"
        );
        for (const e of s.g.edges.filter((x) => x.rel === "FLOWS_TO")) {
            const [a, b] = [s.g.node(e.from), s.g.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
        }
    });
});

describe("I1: tee at the end of a pipe writes the left side's output", () => {
    it("parses `echo k=v | tee -a $GITHUB_OUTPUT` and `printf ... | tee -a` into step outputs", () => {
        const t = build({
            [WF]: wf(
                run(
                    'echo "version=$(cat VERSION)" | tee -a "$GITHUB_OUTPUT"\nprintf "sha=%s\\n" "$(git rev-parse HEAD)" | tee -a "$GITHUB_OUTPUT"',
                    ["        id: s"]
                ),
                run('echo "${{ steps.s.outputs.version }} ${{ steps.s.outputs.sha }}"')
            ),
        });
        const out = (name: string) => t.h.all("CallOutput").find((c) => c.name === name)!;
        // `version` is possible: the dynamic text written after it may hold another record of the name (I3).
        expect(t.into(out("version").id)).toEqual([["CmdSubst", "possible"]]);
        expect(t.into(out("sha").id)).toEqual([["CmdSubst", "definite"]]);
        expect(t.h.props(out("version")).opaque).toBe(false);
    });
});

describe("I2: an overwritten output record never becomes the output", () => {
    it("lets only the last unconditional record of a name flow into the CallOutput", () => {
        const t = build({
            [WF]: wf(
                run('echo "tag=$(git describe)" >> "$GITHUB_OUTPUT"\necho "tag=v1.0.0" >> "$GITHUB_OUTPUT"', [
                    "        id: s",
                ]),
                run('echo "${{ steps.s.outputs.tag }}"')
            ),
        });
        expect(
            t.path(t.at("CmdSubst", WF, "$(git describe)"), t.at("IndexAccess", WF, "steps.s.outputs.tag"))
        ).toBeNull();
        // Only the surviving record's operation WRITES the output.
        const writes = t.g.edges.filter((e) => e.rel === "WRITES" && t.g.node(e.to).type === "CallOutput");
        expect(writes.filter((e) => t.g.node(e.from).type === "FileWrite").map((e) => t.g.node(e.from).line)).toEqual([
            8,
        ]);
    });
});

describe("I3: records of unknown name and writes to unknown paths may overwrite anything", () => {
    it("makes a later read of a GITHUB_ENV version possible after an unknown-name record", () => {
        const t = build({
            [WF]: wf(
                run('echo "BUILD_ID=$(date +%s)" >> "$GITHUB_ENV"'),
                run('cat settings.env >> "$GITHUB_ENV"'),
                run('echo "$BUILD_ID" > id.txt')
            ),
        });
        expect(t.into(t.at("ParamExp", WF, "$BUILD_ID"))).toEqual([["ResourceVersion", "possible"]]);
    });

    it("makes a record possible when dynamic text follows it in the same step's file", () => {
        const t = build({ [WF]: wf(run('echo "MODE=fast" >> "$GITHUB_ENV"\necho "$EXTRA" >> "$GITHUB_ENV"')) });
        expect(t.h.props(t.versions("MODE")[0]).certainty).toBe("possible");
    });

    it("makes a later read of a file version possible after a write to a path that is not static", () => {
        const t = build({
            [WF]: wf(
                run('echo "$(date +%s)" > id.txt'),
                run('echo x > "$OUT"'),
                run("cat id.txt"),
                run("cat id.txt", [])
            ),
        });
        expect(t.into(t.at("FileRead", WF, "id.txt"))).toEqual([["ResourceVersion", "possible"]]);
        const quiet = build({ [WF]: wf(run('echo "$(date +%s)" > id.txt'), run("cat id.txt")) });
        expect(quiet.into(quiet.at("FileRead", WF, "id.txt"))).toEqual([["ResourceVersion", "definite"]]);
    });
});

describe("I4: CI written to GITHUB_ENV", () => {
    it("makes the runner's CI possible for later shell reads (the runner sets CI only when absent)", () => {
        const t = build({ [WF]: wf(run('echo "CI=local" >> "$GITHUB_ENV"'), run('echo "$CI" > ci.txt')) });
        expect(t.into(t.at("ParamExp", WF, "$CI"))).toEqual([
            ["RunnerVariable", "possible"],
            ["ResourceVersion", "definite"],
        ]);
        const none = build({ [WF]: wf(run('echo "$CI" > ci.txt')) });
        expect(none.into(none.at("ParamExp", WF, "$CI"))).toEqual([["RunnerVariable", "definite"]]);
    });
});

describe("I8: invocation chains are memoised and bounded", () => {
    it("builds ten levels of three calls each quickly, with a SHELL_ANALYSIS_LIMIT diagnostic", () => {
        const files: Record<string, string> = { [WF]: wf(run("bash scripts/l0.sh")) };
        for (let i = 0; i < 10; i++)
            files[`scripts/l${i}.sh`] = `#!/bin/bash\n${`bash scripts/l${i + 1}.sh\n`.repeat(3)}`;
        files["scripts/l10.sh"] = '#!/bin/bash\necho "BUILD=$(date +%s)" >> "$GITHUB_ENV"\necho x > f.txt\n';
        const t0 = performance.now();
        const t = build(files);
        expect(performance.now() - t0).toBeLessThan(5000);
        expect(
            t.h
                .all("Diagnostic")
                .filter((d) => d.name === "SHELL_ANALYSIS_LIMIT")
                .map((d) => d.file)
        ).toEqual(["scripts/l3.sh", "scripts/l5.sh", "scripts/l7.sh", "scripts/l9.sh"]);
        // Merged chains: conditional, so no version is definite.
        expect(t.versions("f.txt").map((v) => t.h.props(v).certainty)).toEqual(Array(9).fill("possible"));
    });
});

describe("I9: a truncating tee replaces the file; opaque output is unknown content", () => {
    it("kills the earlier version with `cmd | tee f` and marks it content unknown", () => {
        const t = build({
            [WF]: wf(run('echo "$(date +%s)" > id.txt'), run("git rev-parse HEAD | tee id.txt"), run("cat id.txt")),
        });
        const [, tee] = t.versions("id.txt");
        expect(t.h.props(tee).content).toBe("unknown");
        expect(t.into(t.at("FileRead", WF, "id.txt"))).toEqual([["ResourceVersion", "definite"]]);
        expect(t.g.edges.find((e) => e.rel === "FLOWS_TO" && e.to === t.at("FileRead", WF, "id.txt"))!.from).toBe(
            tee.id
        );
    });
});

describe("an upload of several paths, one of them not known", () => {
    it.each(["${{ steps.x.outputs.file }}", "../outside"])("%s: is read without its entries", (path) => {
        const upload = [
            "      - uses: actions/upload-artifact@v4",
            "        with:",
            "          name: logs",
            "          path: |",
            "            out/a.txt",
            `            ${path}`,
        ];
        const { versions } = build({ [WF]: wf(run("echo x > out/a.txt"), upload) });
        expect(versions("logs")).toHaveLength(1);
    });
});
