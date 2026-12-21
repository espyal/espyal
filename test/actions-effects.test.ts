// Phase 7 Stage 5: the effect model (src/actions/effects.ts) — classification of Bash commands, JavaScript operations
// and action invocations, with their assumptions; B12 possible-writer decisions that query it (hard negatives: an
// external utility stays a possible writer, a function named like a builtin shadows it, JavaScript modules of one YAML
// file stay apart); the Stage 2–4 integration fixes; traversal through modelled boundaries. Inline fixtures only:
// nothing is executed.
import { describe, expect, it } from "vitest";
import { jsEffect, mayWrite, shellEffect } from "../src/actions/effects.js";
import { FlowGraph } from "../src/flow.js";
import { buildGraph } from "../src/generate.js";
import { helpers } from "./helpers.js";
import { invariants } from "./js-tools.js";

const GS9 = "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3";
const UP7 = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9";
const DL8 = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";
const DW28 = "dawidd6/action-download-artifact@a92c7ae74cf1df8810783758581e485ac3aaa309";
const CO = "actions/checkout@11d5960a326750d5838078e36cf38b85af677262";
const CACHE = "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const W = ".github/workflows/w.yml";

function build(files: Record<string, string>) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const r = buildGraph(sources, "x");
    const g = r.graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const P = (s: string | null) => (s ? JSON.parse(s) : {});
    const step = (name: string, file = W) => h.all("Step", { file }).find((s) => s.name === name)!;
    /** The CallOutput `name` declared by step `id`. */
    const output = (id: string, name: string) =>
        h.all("CallOutput").find((n) => n.name === name && h.into(n.id, "DECLARES")[0]?.name === id)!;
    const expr = (value: string, i = 0) => h.all("Expression").filter((n) => n.value === value)[i];
    const ends = (o: { from?: string[]; to?: string[] }) => f.trace(o).paths.map((p) => p.end.kind);
    return { ...r, g, h, f, P, step, output, expr, ends };
}
/** A workflow with jobs (each: its step lines). */
const wf = (jobs: Record<string, string[]>, on = "push", name?: string) =>
    [
        ...(name ? [`name: ${name}`] : []),
        `on: ${on}`,
        "jobs:",
        // Job-level lines (`    needs: …`) before the steps.
        ...Object.entries(jobs).flatMap(([id, lines]) => [
            `  ${id}:`,
            "    runs-on: x",
            ...lines.filter((l) => /^ {4}\S/.test(l)),
            "    steps:",
            ...lines.filter((l) => !/^ {4}\S/.test(l)),
        ]),
        "",
    ].join("\n");
const run = (id: string, lines: string[], extra: string[] = []) => [
    `      - id: ${id}`,
    ...extra,
    "        run: |",
    ...lines.map((l) => `          ${l}`),
];
const script = (id: string, lines: string[], extra: string[] = []) => [
    `      - id: ${id}`,
    `        uses: ${GS9}`,
    ...extra,
    "        with:",
    "          script: |",
    ...lines.map((l) => `            ${l}`),
];
const uses = (ref: string, w: Record<string, string>, id?: string) => [
    `      - ${id ? `id: ${id}\n        ` : ""}uses: ${ref}`,
    "        with:",
    ...Object.entries(w).map(([k, x]) => `          ${k}: ${x}`),
];
const RECORD = 'echo "v=1" >> "$GITHUB_OUTPUT"';
/** B12: the backward end of step `s`'s literal output v. */
const b12 = (t: ReturnType<typeof build>, s = "s") => t.f.boundary(t.output(s, "v").id, "backward");

describe("effect model: classification", () => {
    it("models bash builtins with their manual section, form, dialect and assumptions", () => {
        const echo = shellEffect({ name: "echo", kind: "builtin", dialect: "bash" });
        expect(echo.unknown).toEqual([]);
        expect(echo.writes).toEqual([{ kind: "stream", name: "stdout" }]);
        expect(echo.rules[0]).toMatch(/Bash Reference Manual 4\.2 echo/);
        expect(echo.applies).toBe("bash 5.x");
        expect(echo.form).toMatch(/no function or alias of the same name/);
        expect(echo.assumptions.join(" ")).toMatch(/GNU Bash 5/);
        expect(mayWrite(echo, "GITHUB_OUTPUT")).toBe(false);
        for (const name of [":", "true", "test", "[", "cd", "printf", "read", "export", "local"])
            expect(mayWrite(shellEffect({ name, kind: "builtin", dialect: "bash" }), "GITHUB_OUTPUT")).toBe(false);
        expect(shellEffect({ name: "cd", kind: "builtin", dialect: "bash" }).process[0]).toMatch(/working directory/);
        // A declaration builtin the frontend calls external is still the builtin (BRM 3.7.2: before PATH).
        expect(shellEffect({ name: "export", kind: "external", dialect: "bash" }).unknown).toEqual([]);
    });

    it("keeps builtins with effects beyond the parsed redirections unknown (eval, exec, enable, history, kill)", () => {
        for (const name of ["eval", "trap", "alias", "exec", "enable", "history", "kill"])
            expect(mayWrite(shellEffect({ name, kind: "builtin", dialect: "bash" }), "GITHUB_OUTPUT")).toBe(true);
    });

    it("uses the dialect's table: a bash-only builtin under sh is a PATH lookup (unknown); dash's echo is a builtin", () => {
        const pushd = shellEffect({ name: "pushd", kind: "builtin", dialect: "posix" });
        expect(pushd.unknown[0].what).toMatch(/not a builtin of dash; found through PATH/);
        const echo = shellEffect({ name: "echo", kind: "builtin", dialect: "posix" });
        expect(echo.unknown).toEqual([]);
        expect(echo.rules).toContain("dash(1) Builtins (dash 0.5.12)");
        expect(echo.assumptions[0]).toMatch(/dash/);
    });

    it("never knows an external utility by its name: unknown, with the PATH assumption recorded", () => {
        for (const name of ["grep", "jq", "git", "sed", "tee", "awk"]) {
            const e = shellEffect({ name, kind: "external", dialect: "bash" });
            expect(e.unknown).toEqual([
                { what: `${name}: an external program found through PATH; no model of its effects`, scope: "local" },
            ]);
            expect(e.assumptions).toEqual(["the program is whatever PATH resolves the name to on the runner"]);
            expect(mayWrite(e, "GITHUB_OUTPUT")).toBe(true);
        }
        const analysed = shellEffect({ name: "./a.sh", kind: "script", dialect: "bash", program: { analysed: true } });
        expect(mayWrite(analysed, "GITHUB_OUTPUT")).toBe(false);
        const notParsed = { analysed: false as const, reason: "not found" };
        expect(
            shellEffect({ name: "./b.sh", kind: "script", dialect: "bash", program: notParsed }).unknown[0].what
        ).toBe("./b.sh: not found");
    });

    it("classifies JavaScript operations: unknown calls and child processes unknown, GitHub API requests a service", () => {
        expect(
            jsEffect({ type: "OpaqueCall", props: { callee: "lib.run", reason: "external API without a model" } })
                .unknown
        ).toEqual([{ what: "lib.run: external API without a model", scope: "local" }]);
        const api = jsEffect({
            type: "OpaqueCall",
            props: {
                callee: "github.rest.issues.get",
                reason: "a GitHub API request through the github-script API client: an unknown effect, not modelled (GS4)",
            },
        });
        expect(api.unknown[0].scope).toBe("service");
        expect(mayWrite(api, "GITHUB_OUTPUT")).toBe(false);
        expect(
            mayWrite(jsEffect({ type: "ChildProcess", props: { api: "child_process.exec" } }), "GITHUB_OUTPUT")
        ).toBe(true);
        expect(
            mayWrite(
                jsEffect({ type: "FileWrite", props: { api: "fs.writeFileSync", base: "unknown" } }),
                "GITHUB_OUTPUT"
            )
        ).toBe(true);
        expect(
            mayWrite(
                jsEffect({ type: "FileWrite", props: { api: "fs.writeFileSync", base: "workspace", path: "a.txt" } }),
                "GITHUB_OUTPUT"
            )
        ).toBe(false);
    });
});

describe("B12 through the effect model", () => {
    it("stays constant for a step of bash builtins only (their only file effects are the parsed redirections)", () => {
        const t = build({
            [W]: wf({ j: run("s", ["cd sub", "export A=1", "test -f x && : ", "printf '%s' a > out.txt", RECORD]) }),
        });
        expect(b12(t).kind).toBe("constant");
    });

    it("hard negative: an external utility without any redirection stays a possible writer", () => {
        const t = build({ [W]: wf({ j: run("s", [RECORD, "grep -q x f.txt"]) }) });
        expect(b12(t)).toMatchObject({ kind: "possible-writer" });
        expect(b12(t).detail).toMatch(/: grep \(\.github\/workflows\/w\.yml:9\)$/);
    });

    it("hard negative: a function named echo defined in the script shadows the builtin (its body is classified)", () => {
        const t = build({
            [W]: wf({ j: run("s", ['echo() { logger "$@"; }', "printf 'v=1\\n' >> \"$GITHUB_OUTPUT\"", "echo done"]) }),
        });
        // The call binds to the function (BRM 3.7.2: functions before builtins), so the builtin model does not apply.
        const call = t.h.all("ShellCommand").find((n) => n.name === "echo" && t.h.props(n).kind === "function")!;
        expect(call).toBeDefined();
        const e = shellEffect({ name: "echo", kind: "function", dialect: "bash", program: { analysed: true } });
        expect(e.form).toBe("runs code Espyal analyses");
        expect(b12(t).detail).toMatch(/: logger \(\.github\/workflows\/w\.yml:8\)$/);
        // Without the function, echo is the builtin.
        const u = build({ [W]: wf({ j: run("s", ["printf 'v=1\\n' >> \"$GITHUB_OUTPUT\"", "echo done"]) }) });
        expect(b12(u).kind).toBe("constant");
    });

    it("classifies by the dialect: pushd under sh is not a dash builtin; exec without a command is unknown", () => {
        const t = build({ [W]: wf({ j: run("s", [RECORD, "pushd sub"], ["        shell: sh"]) }) });
        expect(b12(t).detail).toMatch(/: pushd \(/);
        const u = build({ [W]: wf({ j: run("s", [RECORD, "pushd sub"]) }) });
        expect(b12(u).kind).toBe("constant");
        const x = build({ [W]: wf({ j: run("s", ["exec 3>out.log", RECORD]) }) });
        expect(b12(x).detail).toMatch(/: exec \(/);
    });

    it("counts a JavaScript unknown call, but not a GitHub API request (a service effect, GS4)", () => {
        const t = build({
            [W]: wf({
                j: [
                    ...script("a", ["core.setOutput('v', '1');", "await github.rest.issues.get({});"]),
                    ...script("b", ["core.setOutput('v', '1');", "require('helper').go();"]),
                ],
            }),
        });
        expect(b12(t, "a").kind).toBe("constant");
        expect(b12(t, "b").detail).toMatch(/require\(\)\.go \(unknown call\)|go \(unknown call\)/);
    });

    it("keys JavaScript modules by identity: two github-script steps of one YAML file stay apart (hard negative)", () => {
        const t = build({
            [W]: wf({
                j: [
                    ...script("a", ["core.setOutput('v', '1');", "require('child_process').execSync('ls');"]),
                    ...script("b", ["core.setOutput('v', '2');"]),
                ],
            }),
        });
        expect(b12(t, "a").detail).toMatch(/child process of child_process\.execSync/);
        expect(b12(t, "b")).toEqual({
            kind: "constant",
            detail: "output v: written as literal text by the analysed program (GITHUB_OUTPUT)",
        });
        invariants(t.graph);
    });
});

describe("fix a: a cross-run download links to uploads of any workflow, its own included", () => {
    const t = build({
        [W]: wf(
            {
                up: [...run("w", ["echo 1 > r.txt"]), ...uses(UP7, { name: "r", path: "r.txt" })],
                dl: [
                    "    needs: up",
                    ...uses(DL8, { name: "r", "run-id": "${{ inputs.run }}", "github-token": "${{ github.token }}" }),
                    ...uses(UP7, { name: "r", path: "r.txt" }),
                ],
                later: ["    needs: dl", ...uses(UP7, { name: "r", path: "r.txt" })],
                dw: uses(DW28, { name: "r", run_id: "${{ inputs.run }}" }),
            },
            "workflow_dispatch",
            "Self"
        ),
        ".github/workflows/other.yml": wf({ o: uses(UP7, { name: "r", path: "r.txt" }) }, "push", "Other"),
    });
    const ups = t.h
        .all("ResourceVersion")
        .filter((v) => t.P(v.props).operation && v.name === "r" && t.P(v.props).lifecycle);
    const artifact = (job: string, file = W) =>
        ups.find((v) => v.file === file && t.h.into(t.P(v.props).operation, "HAS_STEP").some((j) => j.name === job))
            ?.id;
    const read = (stepIdx: number, job: string) => {
        const st = t.h.all("Step", { file: W }).filter((s) => t.h.into(s.id, "HAS_STEP")[0]?.name === job)[stepIdx];
        return t.g.edges.filter((e) => e.rel === "READS" && e.from === st.id && t.P(e.props).channel === "artifact");
    };

    it("links an earlier job's upload of its own workflow and another workflow's, possibly, with match evidence", () => {
        // The jobs' structure is as declared (`needs`), so this run's later uploads are not seen.
        const rs = read(0, "dl");
        const to = rs.map((e) => e.to);
        expect(to).toContain(artifact("up"));
        expect(to).toContain(artifact("o", ".github/workflows/other.yml"));
        for (const e of rs)
            expect(t.P(e.props)).toMatchObject({ certainty: "possible", source: "summary", rule: ["DA5"] });
        expect(rs.every((e) => ["name", "name+workflow"].includes(t.P(e.props).match))).toBe(true);
    });

    it("excludes this run's own later uploads (a later step of the job, a job that needs it), per Phase 5", () => {
        const to = read(0, "dl").map((e) => e.to);
        expect(to).not.toContain(artifact("dl"));
        expect(to).not.toContain(artifact("later"));
    });

    it("dawidd6 with run_id: its own workflow's uploads too (DW1)", () => {
        const to = read(0, "dw").map((e) => e.to);
        expect(to).toContain(artifact("up"));
        expect(to).toContain(artifact("o", ".github/workflows/other.yml"));
    });
});

describe("fix b: github-script outputs its analysed script writes are program-written", () => {
    const t = build({
        [W]: wf({
            j: [
                ...script(
                    "a",
                    ["core.setOutput('sha', process.env.X);", "return 'r';"],
                    ["        env: { X: from-a }"]
                ),
                ...script("b", ["core.setOutput(process.env.N, 1);", "core.setOutput('o', 2);"]),
                ...script("c", ["require('child_process').execSync('ls');", "core.setOutput('o', 3);"]),
                ...run("z", [
                    "echo ${{ steps.a.outputs.sha }} ${{ steps.a.outputs.result }} ${{ steps.a.outputs.none }}",
                    "echo ${{ steps.b.outputs.o }} ${{ steps.b.outputs.other }} ${{ steps.c.outputs.o }} ${{ steps.c.outputs.other }}",
                ]),
            ],
        }),
    });
    const resolution = (ref: string) => {
        const e = t.g.edges.find(
            (x) => x.rel === "REFERS_TO" && x.to === t.output(ref.split(".")[1], ref.split(".")[3]).id
        )!;
        return t.P(e.props).resolution;
    };

    it("resolves written outputs and result exactly: no action-output end beside the program's origins", () => {
        for (const ref of ["steps.a.outputs.sha", "steps.a.outputs.result", "steps.b.outputs.o", "steps.c.outputs.o"]) {
            expect(resolution(ref)).toBe("exact");
            expect(t.ends({ to: [t.expr(ref).id] })).not.toContain("action-output");
        }
        expect(t.ends({ to: [t.expr("steps.a.outputs.sha").id] })).toEqual(["constant"]);
        expect(t.P(t.output("a", "sha").props)).toMatchObject({ provider: "external", program: "analysed" });
        invariants(t.graph);
    });

    it("keeps external for an output the step may write unseen: a computed record name, an unknown effect", () => {
        for (const ref of ["steps.b.outputs.other", "steps.c.outputs.other"]) {
            expect(resolution(ref)).toBe("external");
            expect(t.ends({ to: [t.expr(ref).id] })).toEqual(["action-output"]);
        }
    });

    it("an output nothing in a fully analysed script can write: exact, with no value bound", () => {
        expect(resolution("steps.a.outputs.none")).toBe("exact");
        expect(t.ends({ to: [t.expr("steps.a.outputs.none").id] })).toEqual(["unbound"]);
    });

    it("keeps @v7 opaque: its outputs stay external (Phase 2 invariant)", () => {
        const u = build({
            [W]: wf({
                j: [
                    "      - id: a",
                    "        uses: actions/github-script@v7",
                    "        with:",
                    "          script: core.setOutput('o', 1)",
                    ...run("z", ["echo ${{ steps.a.outputs.o }}"]),
                ],
            }),
        });
        const e = u.g.edges.find((x) => x.rel === "REFERS_TO" && u.g.node(x.to).name === "o")!;
        expect(u.P(e.props).resolution).toBe("external");
    });
});

describe("fix c: a step env entry's expression reads the env context without that entry", () => {
    const t = build({
        [W]: wf({
            j: [
                ...run("w", ['echo "PR=$(cat n.txt)" >> "$GITHUB_ENV"']),
                "      - env:",
                "          PR: ${{ env.PR }}",
                '        run: echo "$PR"',
                "      - env:",
                "          PR: fixed",
                '        run: echo "${{ env.PR }}"',
            ],
        }),
    });

    it("reaches the GITHUB_ENV record an earlier step wrote", () => {
        const origins = t.f.trace({ to: [t.expr("env.PR", 0).id] }).paths.map((p) => p.nodes[0].name);
        expect(origins).toContain("n.txt");
    });

    it("hard negative: in run:, the step's own env: still beats GITHUB_ENV (Q3)", () => {
        const origins = t.f.trace({ to: [t.expr("env.PR", 1).id] }).paths.map((p) => p.nodes[0].name);
        expect(origins).not.toContain("n.txt");
    });
});

describe("fix d: a catch parameter is an exception origin", () => {
    it("ends at the value thrown into the handler", () => {
        const t = build({ "a.js": "try { f(); } catch (e) { console.log(e.message); }\n" });
        const out = t.h.all("StandardStream").find((n) => n.language === "javascript" && n.name === "stdout")!;
        expect(t.f.trace({ to: [out.id] }).paths.map((p) => p.end)).toContainEqual({
            kind: "exception",
            detail: "e: the value thrown into this catch handler (by code in its try block, or code it calls)",
        });
    });
});

describe("traversal through modelled boundaries", () => {
    it("files -> artifact -> files, forward and backward, across jobs", () => {
        const t = build({
            [W]: wf({
                a: [...run("w", ["echo hello > out/r.txt"]), ...uses(UP7, { name: "r", path: "out" })],
                b: ["    needs: a", ...uses(DL8, { name: "r", path: "in" }), ...run("c", ["cat in/r.txt"])],
            }),
        });
        const read = t.h.all("FileRead").find((n) => t.h.props(n).path === "in/r.txt")!;
        const write = t.h.all("FileWrite").find((n) => t.h.props(n).path === "out/r.txt")!;
        const back = t.f.trace({ to: [read.id] }).paths;
        expect(back.map((p) => [p.nodes[0].id, p.end.kind])).toContainEqual([write.id, "constant"]);
        const fwd = t.f.trace({ from: [write.id], to: [read.id] }).paths;
        expect(fwd).toHaveLength(1);
        expect(fwd[0].nodes.map((n) => t.g.node(n.id).name)).toEqual([null, "out/r.txt", "r", "in/r.txt", null]);
    });

    it("files -> cache -> files: a later restore reads what a save stored, possibly", () => {
        const t = build({
            [W]: wf({
                a: [...run("w", ["echo dep > .deps/x"]), ...uses(CACHE, { key: "k1", path: ".deps" })],
                b: [...uses(CACHE, { key: "k1", path: ".deps" }), ...run("c", ["cat .deps/x"])],
            }),
        });
        const read = t.h.all("FileRead").find((n) => t.h.props(n).path === ".deps/x")!;
        const write = t.h.all("FileWrite").find((n) => t.h.props(n).path === ".deps/x")!;
        const p = t.f.trace({ from: [write.id], to: [read.id] }).paths;
        expect(p).toHaveLength(1);
        expect(p[0].certainty).toBe("possible");
    });

    it("inputs -> outputs through a summary, isolated per invocation of a composite action", () => {
        const t = build({
            [W]: wf({
                j: [
                    "      - id: c1",
                    "        uses: ./act",
                    "        with: { r: one }",
                    "      - id: c2",
                    "        uses: ./act",
                    "        with: { r: two }",
                    ...run("z", ["echo ${{ steps.c1.outputs.ref }} ${{ steps.c2.outputs.ref }}"]),
                ],
            }),
            "act/action.yml": [
                "name: a",
                "inputs: { r: { description: r } }",
                "outputs: { ref: { value: '${{ steps.co.outputs.ref }}' } }",
                "runs:",
                "  using: composite",
                "  steps:",
                "    - id: co",
                `      uses: ${CO}`,
                "      with: { ref: '${{ inputs.r }}', path: p }",
                "",
            ].join("\n"),
        });
        const arg = (v: string) => t.h.all("Argument").find((n) => n.name === "r" && t.h.code(n).includes(v))!.id;
        const reached = (v: string) => t.f.trace({ from: [arg(v)] }).paths.flatMap((p) => p.nodes.map((n) => n.id));
        expect(reached("one")).toContain(t.expr("steps.c1.outputs.ref").id);
        expect(reached("one")).not.toContain(t.expr("steps.c2.outputs.ref").id);
        const back = t.f.trace({ to: [t.expr("steps.c2.outputs.ref").id] }).paths;
        const origins = back.map((p) => p.nodes[0].id);
        expect(origins).toContain(arg("two"));
        expect(origins).not.toContain(arg("one"));
        // The output's platform alternative (CO8: '' for a SHA ref) is an origin of its own.
        expect(back.some((p) => p.end.kind === "action-output" || p.end.kind === "platform")).toBe(true);
    });

    it("github-script code -> runner records -> a later step, forward; an unknown effect explained at its end", () => {
        const t = build({
            [W]: wf({
                j: [
                    ...script(
                        "a",
                        [
                            "core.exportVariable('V', process.env.X);",
                            "require('child_process').execSync(process.env.X);",
                        ],
                        ["        env: { X: from-a }"]
                    ),
                    ...run("z", ['echo "$V"']),
                ],
            }),
        });
        const x = t.h.all("EnvVar").find((n) => n.name === "X")!.id;
        const ends = t.ends({ from: [x] });
        expect(ends).toContain("child-process");
        const reached = t.f.trace({ from: [x] }).paths.flatMap((p) => p.nodes.map((n) => n.file));
        expect(reached).toContain(W);
        const shellRead = t.f
            .trace({ from: [x] })
            .paths.some((p) => p.nodes.some((n) => n.type === "ParamExp" && n.name === "V"));
        expect(shellRead).toBe(true);
    });
});
