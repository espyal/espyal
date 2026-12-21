// Phase 7 review fixes (stage A): regression tests, one describe per finding of the independent review. Benign inline
// fixtures only (issue titles, build outputs); nothing is executed.
import { describe, expect, it } from "vitest";
import * as effects from "../src/actions/effects.js";
import { shellEffect } from "../src/actions/effects.js";
import { FlowGraph } from "../src/flow.js";
import { buildGraph } from "../src/generate.js";
import { ingestEmbedded } from "../src/javascript/frontend.js";
import { Graph } from "../src/graph.js";
import { helpers } from "./helpers.js";
import { invariants } from "./js-tools.js";
import { compatible } from "../src/gha/runner/state.js";

const GS9 = "actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3";
const UP7 = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9";
const DL8 = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";
const CO = "actions/checkout@11d5960a326750d5838078e36cf38b85af677262";
const W = ".github/workflows/w.yml";
const TITLE = "github.event.issue.title";

function build(files: Record<string, string>) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const r = buildGraph(sources, "x");
    const g = r.graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const P = (s: string | null) => (s ? JSON.parse(s) : {});
    const expr = (value: string, i = 0) => h.all("Expression").filter((n) => n.value === value)[i];
    const output = (id: string, name: string) =>
        h.all("CallOutput").find((n) => n.name === name && h.into(n.id, "DECLARES")[0]?.name === id)!;
    /** Forward paths from expression `a` to the reference `b`. */
    const reaches = (a: string, b: string) => f.trace({ from: [expr(a).id], to: [expr(b).id] }).paths;
    const ends = (to: string) => [...new Set(f.trace({ to: [expr(to).id] }).paths.map((p) => p.end.kind))].sort();
    return { ...r, g, h, f, P, expr, output, reaches, ends };
}
const wf = (steps: string[], on = "issues") =>
    [`on: ${on}`, "jobs:", "  j:", "    runs-on: x", "    steps:", ...steps, ""].join("\n");
const script = (id: string, lines: string[], extra: string[] = []) => [
    `      - id: ${id}`,
    `        uses: ${GS9}`,
    ...extra,
    "        with:",
    "          script: |",
    ...lines.map((l) => `            ${l}`),
];
const run = (id: string, lines: string[], extra: string[] = []) => [
    `      - id: ${id}`,
    ...extra,
    "        run: |",
    ...lines.map((l) => `          ${l}`),
];
const echo = (ref: string) => [`      - run: echo "\${{ ${ref} }}"`];
/** B12: the backward end of step `s`'s literal output o. */
const b12 = (t: ReturnType<typeof build>, s = "s") => t.f.boundary(t.output(s, "o").id, "backward");

describe("B1: a ${{ }} site in a directly returned value reaches the result", () => {
    it.each([
        ["a string", "return '${{ github.event.issue.title }}';"],
        ["a template", "return `t ${{ github.event.issue.title }}`;"],
        ["code", "return ${{ github.event.issue.title }};"],
    ])("%s", (_, body) => {
        const t = build({ [W]: wf([...script("s", [body]), ...echo("steps.s.outputs.result")]) });
        expect(t.reaches(TITLE, "steps.s.outputs.result")).toHaveLength(1);
        invariants(t.graph);
    });

    it("precision: a comment's site still reaches nothing", () => {
        const t = build({
            [W]: wf([
                ...script("s", ["// ${{ github.event.issue.title }}", "return 1;"]),
                ...echo("steps.s.outputs.result"),
            ]),
        });
        expect(t.reaches(TITLE, "steps.s.outputs.result")).toEqual([]);
    });
});

describe("B5: steps sharing one script through a YAML alias keep their ${{ }} sites apart", () => {
    const t = build({
        [W]: wf([
            "      - id: a",
            `        uses: ${GS9}`,
            "        env: {X: '${{ github.event.issue.title }}'}",
            "        with:",
            "          script: &s |",
            "            const v = '${{ env.X }}';",
            "            core.setOutput('o', v);",
            "      - id: b",
            `        uses: ${GS9}`,
            "        env: {X: '${{ github.event.issue.body }}'}",
            "        with:",
            "          script: *s",
            ...echo("steps.a.outputs.o"),
            ...echo("steps.b.outputs.o"),
        ]),
    });

    it("each step's value reaches only its own output", () => {
        expect(t.reaches(TITLE, "steps.a.outputs.o")).toHaveLength(1);
        expect(t.reaches(TITLE, "steps.b.outputs.o")).toEqual([]);
        expect(t.reaches("github.event.issue.body", "steps.b.outputs.o")).toHaveLength(1);
        expect(t.reaches("github.event.issue.body", "steps.a.outputs.o")).toEqual([]);
    });

    it("enters the script at the step: INTERPOLATES edges carry the step as call site", () => {
        const into = t.g.edges.filter(
            (e) =>
                e.rel === "FLOWS_TO" && t.P(e.props).via === "INTERPOLATES" && t.g.node(e.to).language === "javascript"
        );
        expect(into).toHaveLength(2);
        const steps = t.h.all("Step").filter((s) => s.name === "a" || s.name === "b");
        expect(into.map((e) => [t.P(e.props).call, t.P(e.props).site]).sort()).toEqual(
            steps.map((s) => ["enter", s.id]).sort()
        );
        expect(t.P(t.g.node(into[0].to).props).expression).toEqual(into.map((e) => e.from));
        invariants(t.graph);
    });
});

describe("B6: a ${{ inputs.x }} site in a composite action's github-script stays in its invocation", () => {
    const composite = (inner: string[], out: string) => ({
        [W]: wf([
            "      - id: a",
            "        uses: ./act",
            "        with: {v: '${{ github.event.issue.title }}'}",
            "      - id: c",
            "        uses: ./act",
            "        with: {v: '${{ github.event.issue.body }}'}",
            ...echo("steps.a.outputs.r"),
            ...echo("steps.c.outputs.r"),
        ]),
        "act/action.yml": [
            "inputs: {v: {description: x}}",
            "runs:",
            "  using: composite",
            "  steps:",
            ...inner.map((l) => `  ${l}`),
            "outputs:",
            `  r: {value: "\${{ steps.in.outputs.${out} }}"}`,
            "",
        ].join("\n"),
    });
    it.each([
        ["setOutput", ["const v = '${{ inputs.v }}';", "core.setOutput('o', v);"], "o"],
        ["return", ["return '${{ inputs.v }}';"], "result"],
    ])("%s: forward and backward, per caller", (_, body, out) => {
        const t = build(composite(script("in", body), out));
        expect(t.reaches(TITLE, "steps.a.outputs.r")).toHaveLength(1);
        expect(t.reaches(TITLE, "steps.c.outputs.r")).toEqual([]);
        expect(t.ends("steps.a.outputs.r")).not.toContain("caller");
        expect(t.ends("steps.a.outputs.r")).toContain("platform");
        invariants(t.graph);
    });
});

describe("B3: loading code Espyal does not analyse is an unknown effect in B12", () => {
    it.each([
        ["require('lodash')", /loads lodash \(not analysed\)/],
        ["require(process.env.M)", /loads a module named at run time/],
        ["await import('/abs/x.mjs')", /loads \/abs\/x\.mjs/],
        ["require('./missing.js')", /loads \.\/missing\.js/],
    ])("github-script %s", (load, detail) => {
        const t = build({
            [W]: wf([...script("s", ["core.setOutput('o', 'lit');", `${load};`]), ...echo("steps.s.outputs.o")]),
        });
        expect(b12(t)).toMatchObject({ kind: "possible-writer" });
        expect(b12(t).detail).toMatch(detail);
    });

    it("run: node x.js loading a package", () => {
        const t = build({
            [W]: wf([...run("s", ["node x.js"]), ...echo("steps.s.outputs.o")], "push"),
            "x.js": "require('fs').appendFileSync(process.env.GITHUB_OUTPUT, 'o=lit\\n');\nrequire('lodash');\n",
        });
        expect(b12(t).detail).toMatch(/loads lodash \(not analysed\) \(x\.js:2\)/);
    });

    it.each(["require('fs')", "require('node:path')", "require('@actions/core')", "require('./local.js')"])(
        "precision: %s (a builtin, a modelled package, an analysed module) stays constant",
        (load) => {
            const t = build({
                [W]: wf([...script("s", ["core.setOutput('o', 'lit');", `${load};`]), ...echo("steps.s.outputs.o")]),
                "local.js": "module.exports = 1;\n",
            });
            expect(b12(t).kind).toBe("constant");
        }
    );
});

describe("B4: an environment that may define shell code makes builtins unknown", () => {
    const RECORD = 'echo "o=lit" >> "$GITHUB_OUTPUT"';
    it.each([
        ["step env BASH_ENV", [], ["        env: {BASH_ENV: ./setup.sh}"], /BASH_ENV in env: \(/],
        [
            "step env BASH_FUNC_echo%%",
            [],
            ["        env: {'BASH_FUNC_echo%%': '() { :; }'}"],
            /BASH_FUNC_echo%% in env:/,
        ],
        ["workflow env ENV, shell sh", [], ["        shell: sh"], /ENV in env:/],
        [
            "earlier GITHUB_ENV record",
            run("p", ['echo "BASH_ENV=./setup.sh" >> "$GITHUB_ENV"']),
            [],
            /GITHUB_ENV record of BASH_ENV/,
        ],
        [
            "GITHUB_ENV record of a computed name",
            run("p", ['echo "$N=x" >> "$GITHUB_ENV"']),
            [],
            /whose name is not static/,
        ],
    ])("%s", (k, pre, extra, why) => {
        const text = wf([...pre, ...run("s", [RECORD, "echo done"], extra), ...echo("steps.s.outputs.o")], "push");
        const t = build({ [W]: k.startsWith("workflow") ? `env: {ENV: ./rc}\n${text}` : text });
        expect(b12(t)).toMatchObject({ kind: "possible-writer" });
        expect(b12(t).detail).toMatch(/: echo \(/);
        expect(b12(t).detail).toMatch(why);
    });

    it("precision: without such a variable the builtins stay harmless; bash reads no ENV", () => {
        const t = build({
            [W]: wf(
                [...run("s", [RECORD, "echo done"], ["        env: {MY_ENV: x}"]), ...echo("steps.s.outputs.o")],
                "push"
            ),
        });
        expect(b12(t).kind).toBe("constant");
        const bash = build({
            [W]: `env: {ENV: ./rc}\n${wf([...run("s", [RECORD, "echo done"]), ...echo("steps.s.outputs.o")], "push")}`,
        });
        expect(b12(bash).kind).toBe("constant");
    });

    it("records the assumption on the builtin model and falls back to unknown when it does not hold", () => {
        const e = shellEffect({ name: "echo", kind: "builtin", dialect: "bash" });
        expect(e.assumptions).toContain(
            "no BASH_ENV/ENV/exported functions in the environment (the step's env and earlier GITHUB_ENV records set none)"
        );
        expect(effects.mayWrite(e, "GITHUB_OUTPUT")).toBe(false);
        const u = shellEffect({ name: "echo", kind: "builtin", dialect: "bash", environment: "BASH_ENV in env:" });
        expect(effects.mayWrite(u, "GITHUB_OUTPUT")).toBe(true);
    });
});

describe("I4: a site after a number's digits parses (digit placeholder)", () => {
    it.each(["return 1${{ github.event.issue.number }};", "return 1.${{ github.event.issue.number }};"])(
        "%s",
        (body) => {
            const t = build({ [W]: wf([...script("s", [body]), ...echo("steps.s.outputs.result")]) });
            expect(t.h.all("Diagnostic").filter((d) => t.h.props(d).code === "JS_SYNTAX")).toEqual([]);
            expect(t.reaches("github.event.issue.number", "steps.s.outputs.result")).toHaveLength(1);
        }
    );

    it("precision: a member access after a name ending in a digit, or after a fraction, keeps the name placeholder", () => {
        const t = build({
            [W]: wf(script("s", ["const x1 = {};", "x1.${{ github.event.issue.number }};", "1.5.${{ inputs.m }};"])),
        });
        expect(t.h.all("Diagnostic").filter((d) => t.h.props(d).code === "JS_SYNTAX")).toEqual([]);
    });
});

describe("I5: a site in a binding position declares an interpolated, nameless Variable", () => {
    it("let ${{ x }} = 1", () => {
        const t = build({ [W]: wf(script("s", ["let ${{ github.event.issue.title }} = 1;", "return 1;"])) });
        const vars = t.h.all("Variable").filter((v) => v.language === "javascript" && t.h.props(v).kind === "let");
        expect(vars).toHaveLength(1);
        expect(vars[0].name).toBeNull();
        const ip = t.h.all("Interpolation").find((n) => n.language === "javascript")!;
        expect(t.h.props(vars[0])).toMatchObject({ name: "dynamic", interpolation: ip.id });
        expect(t.h.all("Variable").some((v) => /^_+$/.test(v.name ?? ""))).toBe(false);
        invariants(t.graph);
    });

    it("function ${{ a }}(${{ b }}): no Function, Parameter or Variable named by the placeholder", () => {
        const t = build({ [W]: wf(script("s", ["function ${{ inputs.a }}(${{ inputs.b }}) { return 1; }"])) });
        const rows = ["Function", "Parameter", "Variable"].flatMap((k) => t.h.all(k));
        expect(rows.filter((n) => /^_+$/.test(n.name ?? ""))).toEqual([]);
        expect(t.h.all("Variable").filter((v) => t.h.props(v).interpolation)).toHaveLength(2);
    });
});

describe("I7: the builtin prefix under dash, and boolean inputs as getBooleanInput reads them", () => {
    const RECORD = 'echo "o=lit" >> "$GITHUB_OUTPUT"';
    it("builtin echo under sh is a PATH lookup (dash has no builtin); under bash the builtin", () => {
        const sh = build({
            [W]: wf(
                [...run("s", [RECORD, "builtin echo x"], ["        shell: sh"]), ...echo("steps.s.outputs.o")],
                "push"
            ),
        });
        expect(b12(sh).detail).toMatch(/: echo \(/);
        const bash = build({
            [W]: wf([...run("s", [RECORD, "builtin echo x"]), ...echo("steps.s.outputs.o")], "push"),
        });
        expect(b12(bash).kind).toBe("constant");
        // Any command the prefix runs, also one that sources analysed code.
        const source = build({
            [W]: wf(
                [...run("s", [RECORD, "builtin . ./x.sh"], ["        shell: sh"]), ...echo("steps.s.outputs.o")],
                "push"
            ),
            "x.sh": "echo hi\n",
        });
        expect(b12(source).detail).toMatch(/: \. \(/);
    });

    const job = (w: Record<string, string>, ref: string) => [
        `      - uses: ${ref}`,
        "        with:",
        ...Object.entries(w).map(([k, x]) => `          ${k}: ${x}`),
    ];
    // Quoted: a plain True is a YAML boolean, whose text is already `true`.
    it("include-hidden-files: 'True' keeps hidden files (UA8, getBooleanInput)", () => {
        const t = build({
            [W]: wf(
                [
                    ...run("w", ["echo 1 > dist/a.js", "echo 2 > dist/.env.local"]),
                    ...job({ name: "h", path: "dist", "include-hidden-files": "'True'" }, UP7),
                    ...job({ name: "h", path: "out" }, DL8),
                ],
                "push"
            ),
        });
        const dl = t.h.all("Step")[2];
        const written = t.g.edges.filter((e) => e.rel === "WRITES" && e.from === dl.id).map((e) => t.g.node(e.to).name);
        expect(written).toContain("out/.env.local");
    });

    it("persist-credentials: 'False' writes no .git/config (checkout input-helper: upper-cased TRUE only)", () => {
        const configs = (v: string) =>
            build({ [W]: wf(job({ "persist-credentials": v }, CO), "push") })
                .h.all("ResourceVersion")
                .filter((n) => n.name?.endsWith(".git/config"));
        expect(configs("'False'")).toEqual([]);
        expect(configs("'True'").length).toBeGreaterThan(0);
    });
});

describe("P3: many ${{ }} sites in one script cost linear time", () => {
    // Placement used to scan every node per site (and resolution every site per identifier): sites x nodes.
    const ingest = (n: number) => {
        const value = Array.from({ length: n }, () => "f('${{ a }}', ${{ b }});").join("\n");
        const spans: { start: number; end: number }[] = [];
        for (const m of value.matchAll(/\$\{\{ [ab] \}\}/g)) spans.push({ start: m.index, end: m.index + m[0].length });
        const text = spans.reduce((t, s) => t.slice(0, s.start) + "_".repeat(s.end - s.start) + t.slice(s.end), value);
        const loc = { startOffset: 0, endOffset: 0, line: 1, col: 1, endLine: 1, endCol: 1 };
        const t0 = performance.now();
        const r = ingestEmbedded(new Graph(), {
            text,
            fileId: "File_x",
            map: () => ({ loc }),
            embedded: { owner: "Scalar_x", path: W, format: "github-script", parameters: [], props: {}, spans },
        });
        expect(r.embedded!.sites.size).toBe(2 * n);
        return performance.now() - t0;
    };
    it("4x the sites takes well under 16x the time", () => {
        ingest(500); // warm up
        const small = Math.min(ingest(1000), ingest(1000), ingest(1000));
        const large = Math.min(ingest(4000), ingest(4000), ingest(4000));
        expect(large / small).toBeLessThan(9);
    });
});

describe("D4: no action-level effect model without a consumer", () => {
    it("effects.ts exports no actionEffect", () => {
        expect(Object.keys(effects)).not.toContain("actionEffect");
    });
});

// ---- Fix stage B ----
const CACHE6 = "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const RESTORE6 = "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const SAVE6 = "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
/** Jobs `{id: lines}` of one workflow (each list: the job's lines below `runs-on`). */
const jobs = (on: string, js: Record<string, string[]>) =>
    [`on: ${on}`, "jobs:", ...Object.entries(js).flatMap(([id, l]) => [`  ${id}:`, "    runs-on: x", ...l]), ""].join(
        "\n"
    );
const step = (ref: string, w: Record<string, string>) => [
    `      - uses: ${ref}`,
    "        with:",
    ...Object.entries(w).map(([k, x]) => `          ${k}: ${x}`),
];
const sh = (line: string) => [`      - run: ${line}`];
type T = ReturnType<typeof build>;
const stepOf = (t: T, ref: RegExp, i = 0) =>
    t.h.all("Step").filter((s) => t.g.out(s.id, "CALLS_ACTION").some((e) => ref.test(String(e.key))))[i];
/** The file versions a step writes (by name), each with the FLOWS_TO into it. */
const writes = (t: T, s: string, name: string) =>
    t.g.edges
        .filter((e) => e.rel === "WRITES" && e.from === s && t.g.node(e.to).name === name)
        .map((e) => ({ v: e.to, into: t.g.edges.filter((x) => x.rel === "FLOWS_TO" && x.to === e.to) }));
const fileRead = (t: T, text: string) => t.h.all("FileRead").find((n) => t.h.code(n) === text)!;
const between = (t: T, from: string, to: string) => t.f.trace({ from: [from], to: [to] }).paths;
const kindOf = (t: T, v: string) => t.h.props(t.g.node(t.P(t.g.node(v).props).resource)).kind;

describe("P1: a restore's matches join into one version per path", () => {
    // Every restore matches every save (restore-keys k-): one version per path fed by each match, not one per match.
    const t = build({
        [W]: jobs("push", {
            j: [
                "    steps:",
                ...[0, 1, 2].flatMap((i) =>
                    step(CACHE6, { path: "c", key: `"k-\${{ hashFiles('x${i}') }}"`, "restore-keys": "k-" })
                ),
            ],
        }),
    });
    it("each restore writes one c/** version, with a FLOWS_TO from each saved entry carrying its match", () => {
        for (const i of [0, 1, 2]) {
            const ws = writes(t, stepOf(t, /^actions\/cache@/, i).id, "c/**");
            expect(ws.length).toBe(1);
            expect(ws[0].into.map((e) => kindOf(t, e.from))).toEqual(["cache", "cache", "cache"]);
            // Its own key: the same template; the others: the restore-key prefix.
            expect(ws[0].into.map((e) => [t.P(e.props).match, t.P(e.props).certainty]).sort()).toEqual([
                ["prefix", "possible"],
                ["prefix", "possible"],
                ["same-template", "possible"],
            ]);
        }
    });
});

describe("P2: a download's matched uploads join into one version per destination path", () => {
    const t = build({
        [W]: jobs("push", {
            u0: ["    steps:", ...sh("echo 0 > out/f0.txt"), ...step(UP7, { name: "same", path: "out" })],
            u1: ["    steps:", ...sh("echo 1 > out/f1.txt"), ...step(UP7, { name: "same", path: "out" })],
            d: ["    needs: [u0, u1]", "    steps:", ...step(DL8, { name: "same" }), ...step(DL8, { name: "same" })],
        }),
    });
    it("one ** version fed by both artifacts (each with its match); each entry by its own artifact", () => {
        for (const i of [0, 1]) {
            const s = stepOf(t, /^actions\/download-artifact/, i).id;
            const tree = writes(t, s, "**");
            expect(tree.length).toBe(1);
            expect(tree[0].into.map((e) => [kindOf(t, e.from), t.P(e.props).match, t.P(e.props).certainty])).toEqual([
                ["artifact", "name", "possible"],
                ["artifact", "name", "possible"],
            ]);
            expect(t.h.props(t.g.node(tree[0].v))).toMatchObject({
                match: "name",
                layout: "path",
                certainty: "possible",
            });
            for (const f of ["f0.txt", "f1.txt"]) expect(writes(t, s, f).map((w) => w.into.length)).toEqual([1]);
        }
    });
});

describe("B2: an upload whose name is not static may be a named download's producer", () => {
    const flow = (upload: string[], dlName: string, up = UP7, dl = DL8) =>
        build({
            [W]: jobs("issues", {
                a: [
                    "    strategy:",
                    "      matrix: { os: [linux, mac] }",
                    "    steps:",
                    ...sh(`echo "\${{ ${TITLE} }}" > out/data.txt`),
                    ...upload.map((l) => l.replace("UP", up)),
                ],
                b: ["    needs: a", "    steps:", ...step(dl, { name: dlName }), ...sh("cat data.txt")],
            }),
        });
    const upload = (name: string) => step("UP", { ...(name ? { name } : {}), path: "out" });
    const origins = (t: T) =>
        t.h
            .all("ResourceVersion")
            .filter((v) => t.h.props(v).origin === "external" && kindOf(t, v.id) === "artifact")
            .map((v) => t.h.props(v).reason);

    it("build-${{ matrix.os }} -> build-linux: possible, template-compatible, and the content reaches the read", () => {
        const t = flow(upload('"build-${{ matrix.os }}"'), "build-linux");
        const dl = stepOf(t, /^actions\/download-artifact/).id;
        const [r] = t.g.edges.filter((e) => e.rel === "READS" && e.from === dl).map((e) => t.P(e.props));
        expect(r).toMatchObject({ certainty: "possible", match: "template-compatible", source: "summary" });
        const ps = between(t, t.expr(TITLE).id, fileRead(t, "data.txt").id);
        expect(ps.map((p) => p.certainty)).toEqual(["possible"]);
        expect(ps[0].edges.map((e) => e.match).filter(Boolean)).toEqual(["template-compatible"]);
        expect(origins(t)).toEqual([]);
    });

    it("an unnamed v4-line upload (no verified default name) -> name: artifact: unknown-name, possible", () => {
        const t = flow(upload(""), "artifact", "actions/upload-artifact@v4", "actions/download-artifact@v4");
        const ps = between(t, t.expr(TITLE).id, fileRead(t, "data.txt").id);
        expect(ps.map((p) => p.certainty)).toEqual(["possible"]);
        expect(ps[0].edges.map((e) => e.match).filter(Boolean)).toEqual(["unknown-name"]);
    });

    it("hard negative: build-${{ matrix.os }} never produces dist; the external origin says why", () => {
        const t = flow(upload('"build-${{ matrix.os }}"'), "dist");
        expect(between(t, t.expr(TITLE).id, fileRead(t, "data.txt").id)).toEqual([]);
        expect(origins(t)).toEqual(["no upload the download can see in the analysed workflows can have this name"]);
    });
});

describe("I1: cache keys compatible through a template are linked possibly; case-only differences are not", () => {
    const cache = (save: string, restore: Record<string, string>) => {
        const t = build({
            [W]: jobs("push", {
                s: [
                    "    steps:",
                    ...sh(`echo "\${{ ${TITLE} }}" > cdir/v.txt`),
                    ...step(SAVE6, { path: "cdir", key: save }),
                ],
                r: ["    steps:", ...step(RESTORE6, { path: "cdir", ...restore }), ...sh("cat cdir/v.txt")],
            }),
        });
        const rs = stepOf(t, /restore/).id;
        const matches = t.g.edges.filter((e) => e.rel === "READS" && e.from === rs).map((e) => t.P(e.props).match);
        const unknown = t.h.all("ResourceVersion").filter((v) => t.h.props(v).origin === "cache-unknown").length;
        return { matches, unknown, paths: between(t, t.expr(TITLE).id, fileRead(t, "cdir/v.txt").id).length };
    };
    it.each([
        ["static saved, template restored", "Linux-build", { key: '"${{ runner.os }}-build"' }],
        ["template restore-key prefix", "npm-linux-abc", { key: "zzz", "restore-keys": '"npm-${{ runner.os }}-"' }],
        ["two templates", "\"npm-${{ hashFiles('a') }}\"", { key: "\"npm-${{ hashFiles('b') }}\"" }],
    ])("%s: template-compatible", (_, save, restore) => {
        expect(cache(save, restore)).toEqual({ matches: ["template-compatible"], unknown: 0, paths: 1 });
    });
    it("hard negatives: case-only difference (NV3: server matching not verified), incompatible literal parts", () => {
        expect(cache("npm-ABC", { key: "npm-abc" })).toEqual({ matches: [], unknown: 1, paths: 0 });
        expect(cache('"a-${{ runner.os }}-x"', { key: '"b-${{ runner.os }}-x"' })).toEqual({
            matches: [],
            unknown: 1,
            paths: 0,
        });
    });
    it("compatible(): wildcards per ${{ }} part", () => {
        expect(compatible("a-${{ x }}-z", "a-1-z")).toBe(true);
        expect(compatible("a${{ x }}", "${{ y }}b")).toBe(true);
        expect(compatible("a-${{ x }}", "b-${{ y }}")).toBe(false);
        expect(compatible("${{ x }}-a", "${{ y }}-b")).toBe(false);
        expect(compatible("a.b", "a-b")).toBe(false);
        expect(compatible("${{ x }}.b", "a-b")).toBe(false);
    });
});

describe("I2: a major tag of a once-verified model makes its resource rows possible (NV1)", () => {
    const art = (up: string, dl: string, ca: string) =>
        build({
            [W]: jobs("push", {
                a: [
                    "    steps:",
                    ...sh("echo 1 > out/f.txt"),
                    ...step(up, { path: "out" }),
                    ...step(ca, { path: "out", key: "k" }),
                ],
                b: ["    needs: a", "    steps:", ...step(dl, { name: "artifact" }), ...sh("cat f.txt")],
            }),
        });
    const rows = (t: T) => {
        const v = t.h.all("ResourceVersion").filter((n) => ["artifact", "cache"].includes(kindOf(t, n.id)));
        const w = t.h.all("FileWrite")[0];
        return {
            versions: v.map((n) => [kindOf(t, n.id), t.h.props(n).certainty, t.h.props(n).reason ?? null]),
            path: between(t, w.id, fileRead(t, "f.txt").id).map((p) => p.certainty),
        };
    };
    it("@v7 / @v8 / @v6: artifact and cache versions and the content path are possible, with the reason", () => {
        const r = rows(art("actions/upload-artifact@v7", "actions/download-artifact@v8", "actions/cache@v6"));
        expect(r.versions.map((x) => x.slice(0, 2))).toEqual([
            ["artifact", "possible"],
            ["cache", "possible"],
        ]);
        for (const x of r.versions) expect(x[2]).toMatch(/major tag of a model verified at one commit.*\(NV1\)/);
        expect(r.path).toEqual(["possible"]);
    });
    it("guard: the verified commits stay definite", () => {
        const r = rows(art(UP7, DL8, CACHE6));
        expect(r.versions.map((x) => x[1])).toEqual(["definite", "possible"]); // cache: post save (CA6)
        expect(r.path).toEqual(["definite"]);
    });
});

describe("I3: summary-derived upload and cache WRITES carry provenance; Phase 5-shaped READS keep their props", () => {
    const t = build({
        [W]: jobs("push", {
            a: [
                "    steps:",
                ...step(UP7, { name: "foo", path: "out" }),
                ...step(CACHE6, { path: "c", key: "static-key" }),
            ],
            b: [
                "    needs: a",
                "    steps:",
                ...step(DL8, { name: "foo" }),
                ...step(CACHE6, { path: "c", key: "static-key" }),
            ],
        }),
    });
    const rows = (rel: string, channel: string) =>
        t.g.edges.filter((e) => e.rel === rel && t.P(e.props).channel === channel);
    it("WRITES: source, model, rule", () => {
        for (const channel of ["artifact", "cache"])
            for (const e of rows("WRITES", channel))
                expect(Object.keys(t.P(e.props))).toEqual(expect.arrayContaining(["source", "model", "rule"]));
    });
    it("READS of a same-run artifact / exact cache key: Phase 5 props; the version read carries the provenance", () => {
        const [art] = rows("READS", "artifact");
        expect(Object.keys(t.P(art.props)).sort()).toEqual(["access", "certainty", "channel"]);
        for (const e of [...rows("READS", "artifact"), ...rows("READS", "cache")])
            expect(t.h.props(t.g.node(e.to))).toMatchObject({ source: "summary" });
    });
});

describe("I6: a path: base checkout's initial file versions do not claim the snapshot", () => {
    const t = build({
        [W]: [
            "on: pull_request_target",
            "jobs:",
            "  j:",
            "    runs-on: x",
            "    steps:",
            `      - uses: ${CO}`,
            `      - uses: ${CO}`,
            '        with: {path: base, ref: "${{ github.event.pull_request.base.sha }}"}',
            "      - run: cat base/conf.txt && cat conf.txt && cat base/new.txt",
            `      - uses: ${CO}`,
            '        with: {ref: "${{ github.event.pull_request.head.sha }}"}',
            "",
        ].join("\n"),
        "conf.txt": "x\n",
        "base/conf.txt": "y\n",
    });
    const initial = (name: string) =>
        t.h.props(t.h.all("ResourceVersion").find((n) => n.name === name && t.h.props(n).content === "initial")!);
    it("base/conf.txt: not-snapshot, the checkout step, no snapshot File", () => {
        const p = initial("base/conf.txt");
        expect(p).toMatchObject({ assumption: "not-snapshot", checkout: [t.h.all("Step")[1].id] });
        expect(p.snapshot).toBeUndefined();
        expect(p.reason).toMatch(/base\.sha.*not the snapshot/);
    });
    it("a file not in the repository under base/: not-snapshot, with the checkout's reason", () => {
        const p = initial("base/new.txt");
        expect(p).toMatchObject({ assumption: "not-snapshot" });
        expect(p.reason).toMatch(/base\.sha.*not the snapshot/);
    });
    it("conf.txt (the event checkout and another revision both cover it): possibly-not-snapshot, snapshot kept", () => {
        const p = initial("conf.txt");
        expect(p.assumption).toBe("possibly-not-snapshot");
        expect(p.snapshot).toBeDefined();
    });
});

describe("D3: an unsupported version has no resource operation, and its step says why", () => {
    it("CALLS_ACTION names the unsupported version; no RunnerResource, no WRITES", () => {
        const t = build({
            [W]: jobs("push", {
                j: [
                    "    steps:",
                    ...step("actions/upload-artifact@v3", { name: "dist", path: "dist" }),
                    ...step("actions/cache@v3", { path: "x", key: "k" }),
                ],
            }),
        });
        for (const s of t.h.all("Step")) {
            const [call] = t.g.out(s.id, "CALLS_ACTION");
            expect(t.P(call.props)).toMatchObject({ resolution: "opaque" });
            expect(t.P(call.props).reason).toMatch(/^unsupported version: v3; verified: /);
            expect(t.g.out(s.id, "WRITES")).toEqual([]);
        }
        expect(t.h.all("RunnerResource")).toEqual([]);
    });
});

describe("D5: the upload's default name cites the action.yml manifest", () => {
    it("input name of upload-artifact v7.0.2: UA7 and the manifest", () => {
        const t = build({ [W]: jobs("push", { j: ["    steps:", ...step(UP7, { name: "x", path: "p" })] }) });
        const input = t.h.all("ExternalReference").find((n) => t.h.props(n).default === "artifact")!;
        // Omitted: the artifact version's default name cites it too.
        const u = build({ [W]: jobs("push", { j: ["    steps:", ...step(UP7, { path: "p" })] }) });
        const [v] = u.h.all("ResourceVersion").filter((n) => kindOf(u, n.id) === "artifact");
        expect(u.h.props(v)).toMatchObject({
            defaultName: true,
            manifest: "actions/upload-artifact@cf430e0:action.yml:4-75",
        });
        expect(t.h.props(input)).toMatchObject({
            rule: ["UA7"],
            manifest: "actions/upload-artifact@cf430e0:action.yml:4-75",
        });
    });
});

// (The step-env fix of HIS-INJ03-001 is pinned in actions-effects.test.ts, "fix c".)
describe("Stage 4 pin: an upload/download pair in a composite called twice in one job, traced per call", () => {
    const ACTION = [
        "runs:",
        "  using: composite",
        "  steps:",
        '    - run: echo "${{ env.V }}" > out/f.txt',
        "      shell: bash",
        `    - uses: ${UP7}`,
        "      with: {name: same, path: out}",
        `    - uses: ${DL8}`,
        "      with: {name: same, path: got}",
        "    - run: cat got/f.txt",
        "      shell: bash",
        "",
    ].join("\n");
    const t = build({
        [W]: wf(
            [
                "      - uses: ./art",
                `        env: {V: "\${{ ${TITLE} }}"}`,
                "      - uses: ./art",
                '        env: {V: "${{ github.event.issue.body }}"}',
            ],
            "issues"
        ),
        "art/action.yml": ACTION,
    });
    const [s1, s2] = t.h.all("Step", { file: W });
    const origins = (ctx: string[]) =>
        t.f
            .trace({ to: [fileRead(t, "got/f.txt").id], context: ctx })
            .paths.filter((p) => p.end.kind === "platform")
            .map((p) => [p.nodes[0].name, p.certainty])
            .sort();
    it("the first call reads only its own upload; the second its own and possibly the first call's (same name)", () => {
        expect(origins([s1.id])).toEqual([["github.event.issue.title", "definite"]]);
        expect(origins([s2.id])).toEqual([
            ["github.event.issue.body", "possible"],
            ["github.event.issue.title", "possible"],
        ]);
    });
});

describe("orchestrator: an action ExternalReference reached itself (0-hop) is described", () => {
    it("names the action, never 'external undefined'", () => {
        const wf = "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: some/action@v1\n";
        const { graph } = buildGraph([{ path: ".github/workflows/w.yml", text: wf }], "x");
        const ref = [...graph.nodes.values()].find(
            (n) => n.type === "ExternalReference" && n.name === "some/action@v1"
        )!;
        const b = FlowGraph.fromGraph(graph).boundary(ref.id, "backward");
        expect(b?.detail).toBe("external action some/action@v1 (definition only)");
    });
});
