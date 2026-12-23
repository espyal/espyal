// Phase 7 Stage 4: resource models of action summaries through the runner-state layer. actions/upload-artifact and
// download-artifact (same run, another run with github-token + run-id, v8 / v4 destinations), the third-party
// dawidd6/action-download-artifact (workflow / run_id selection, v6 / v28 destinations), actions/checkout (revision,
// snapshot, path placement, persisted credentials) and actions/cache (key identities and matches, save condition).
// Benign inline fixtures (build outputs, reports, dependency directories); nothing is executed.
import { describe, expect, it } from "vitest";
import { FlowGraph } from "../src/flow.js";
import { buildGraph } from "../src/generate.js";
import { ALLOWED, helpers } from "./helpers.js";

const UP7 = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9";
const DL8 = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";
const DL4 = "actions/download-artifact@v4";
const DW6 = "dawidd6/action-download-artifact@bf251b5aa9c2f7eeb574a96ee720e24f801b7c11";
const DW28 = "dawidd6/action-download-artifact@a92c7ae74cf1df8810783758581e485ac3aaa309";
const CO = "actions/checkout@11d5960a326750d5838078e36cf38b85af677262";
const CACHE = "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const RESTORE = "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const SAVE = "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";

function build(files: Record<string, string>, paths: string[] = []) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const r = buildGraph(sources, "x", [...paths, ...sources.map((s) => s.path)]);
    const g = r.graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const P = (s: string | null) => (s ? JSON.parse(s) : {});
    const step = (file: string, i: number) => h.all("Step", { file })[i];
    const kind = (v: { props: string | null }) => h.props(h.one("RunnerResource", { id: P(v.props).resource })).kind;
    const versions = (k: string, name?: string | null) =>
        h.all("ResourceVersion").filter((v) => kind(v) === k && (name === undefined || v.name === name));
    const reads = (from: string, channel: string) =>
        g.edges
            .filter((e) => e.rel === "READS" && e.from === from && P(e.props).channel === channel)
            .map((e) => ({ to: e.to, ...P(e.props) }));
    const flowsInto = (id: string) => g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === id);
    /** The synthetic origins (external artifact, unknown cache entry) a step's files come from. */
    const origins = (stepId: string) =>
        h
            .all("ResourceVersion")
            .filter((v) => P(v.props).operation === stepId && P(v.props).origin && kind(v) !== "file")
            .map((v) => P(v.props).origin as string);
    const fileRead = (file: string, path: string) => h.all("FileRead", { file }).find((n) => h.props(n).path === path)!;
    /** Backward from a node: its origins' end kinds. */
    const ends = (to: string) => [...new Set(f.trace({ to: [to] }).paths.map((p) => p.end.kind))].sort();
    const origin = (to: string, k: string) => f.trace({ to: [to] }).paths.find((p) => p.end.kind === k);
    return { ...r, g, h, f, P, step, versions, reads, flowsInto, origins, fileRead, ends, origin, sources };
}
const wf = (on: string, jobs: Record<string, string[]>, name?: string) =>
    [
        ...(name ? [`name: ${name}`] : []),
        `on: ${on}`,
        "jobs:",
        ...Object.entries(jobs).flatMap(([id, lines]) => [`  ${id}:`, "    runs-on: ubuntu-latest", ...lines]),
        "",
    ].join("\n");
const steps = (...xs: string[][]) => ["    steps:", ...xs.flat()];
const run = (script: string) => ["      - run: |", ...script.split("\n").map((l) => `          ${l}`)];
const uses = (ref: string, w: Record<string, string> = {}, extra: string[] = []) => [
    `      - uses: ${ref}`,
    ...extra,
    ...(Object.keys(w).length ? ["        with:", ...Object.entries(w).map(([k, x]) => `          ${k}: ${x}`)] : []),
];
const W = ".github/workflows/ci.yml";
const D = ".github/workflows/deploy.yml";

describe("artifacts within one workflow run", () => {
    const t = build({
        [W]: wf("push", {
            build: steps(run('echo "${{ github.sha }}" > dist/app.js'), uses(UP7, { name: "dist", path: "dist/" })),
            test: ["    needs: build", ...steps(uses(DL8, { name: "dist", path: "out" }), run("cat out/app.js"))],
            lint: steps(uses(DL8, { name: "dist", path: "out" }), run("cat out/app.js")),
            early: steps(uses(DL8, { name: "late" }), run("cat app.js"), uses(UP7, { name: "late", path: "app.js" })),
        }),
    });
    const [art] = t.versions("artifact", "dist");
    const value = t.h.all("Interpolation").find((n) => t.h.code(n).includes("github.sha"))!;

    it("carries the uploaded files' content into the artifact and, keeping the layout, into the downloaded files", () => {
        // UA1 / UA2: the upload reads dist/app.js (entry app.js) and the other files under dist/.
        expect(t.flowsInto(art.id).map((e) => [t.g.node(e.from).name, t.P(e.props).channel])).toEqual([
            ["dist/**", "artifact"],
            ["dist/app.js", "artifact"],
        ]);
        expect(t.h.props(art)).toMatchObject({ source: "summary", rule: ["UA1", "UA2", "UA7", "UA8"] });
        // DA1 / DA3: with a name, the files go to path itself: out/app.js.
        const read = t.fileRead(W, "out/app.js");
        const p = t.f.trace({ from: [value.id], to: [read.id] }).paths[0];
        expect(p.nodes.map((n) => n.name)).toContain("dist");
        expect(p.certainty).toBe("definite");
        expect(t.origin(read.id, "constant") ?? t.origin(read.id, "platform")).toBeDefined();
    });

    it("keeps Phase 5's needs semantics: definite with needs, possible without", () => {
        const [test, lint] = [t.step(W, 2), t.step(W, 4)];
        expect(t.reads(test.id, "artifact")).toEqual([
            { to: art.id, access: test.id, channel: "artifact", certainty: "definite" },
        ]);
        expect(t.reads(lint.id, "artifact")).toEqual([
            {
                to: art.id,
                access: lint.id,
                channel: "artifact",
                certainty: "possible",
                reason: "the downloading job does not need the uploading job: it may run first",
            },
        ]);
        const lintRead = t.fileRead(W, "out/app.js");
        expect(t.f.trace({ from: [value.id], to: [lintRead.id] }).paths[0].certainty).toBe("definite");
        const other = t.h.all("FileRead", { file: W }).filter((n) => t.h.props(n).path === "out/app.js")[1];
        expect(t.f.trace({ from: [value.id], to: [other.id] }).paths[0].certainty).toBe("possible");
    });

    it("hard negative: a download before the upload in the same job sees no upload; its files come from outside", () => {
        const early = t.step(W, 6);
        expect(t.reads(early.id, "artifact")).toEqual([]);
        expect(t.origins(early.id)).toEqual(["external"]);
        const read = t.fileRead(W, "app.js");
        expect(t.ends(read.id)).toContain("artifact-external");
        expect(t.f.trace({ from: [value.id], to: [read.id] }).paths).toEqual([]);
    });
});

describe("artifacts across workflow runs", () => {
    const producer = (name: string) =>
        wf(
            "pull_request",
            { b: steps(run("echo ok > report.txt"), uses(UP7, { name: "report", path: "report.txt" })) },
            name
        );
    const t = build({
        [W]: producer("CI"),
        ".github/workflows/other.yml": producer("Other"),
        [D]: wf(
            "\n  workflow_run:\n    workflows: [CI]",
            {
                token: steps(
                    uses(DL8, {
                        name: "report",
                        "run-id": "${{ github.event.workflow_run.id }}",
                        "github-token": "${{ github.token }}",
                    }),
                    run("cat report.txt")
                ),
                none: steps(uses(DL8, { name: "report", "run-id": "${{ github.event.workflow_run.id }}" })),
            },
            "Deploy"
        ),
    });
    const [ci, other] = [W, ".github/workflows/other.yml"].map((f) =>
        t.versions("artifact", "report").find((v) => v.file === f)!
    );

    it("links a run-id + github-token download to the same-named uploads of other workflows, possibly, with evidence", () => {
        const dl = t.step(D, 0);
        expect(t.reads(dl.id, "artifact").map((r) => [r.to, r.certainty])).toEqual([
            [ci.id, "possible"],
            [other.id, "possible"],
        ]);
        // on.workflow_run.workflows names CI: name + workflow; Other only shares the name.
        const evidence = (v: string) =>
            t.g.edges
                .filter((e) => e.rel === "FLOWS_TO" && e.from === v && t.P(e.props).channel === "artifact")
                .map((e) => t.P(e.props).match);
        expect([...new Set(evidence(ci.id))]).toEqual(["name+workflow"]);
        expect([...new Set(evidence(other.id))]).toEqual(["name"]);
        const read = t.fileRead(D, "report.txt");
        expect(t.f.trace({ from: [ci.id], to: [read.id] }).paths[0].certainty).toBe("possible");
    });

    it("hard negative: run-id without a token is ignored (DA5): only this run, which uploads nothing", () => {
        const none = t.step(D, 2);
        expect(t.reads(none.id, "artifact")).toEqual([]);
        expect(t.origins(none.id)).toEqual(["external"]);
    });
});

describe("dawidd6/action-download-artifact", () => {
    const up = (name: string) =>
        wf("push", { b: steps(run("echo 1 > dist/a.txt"), uses(UP7, { name: "dist", path: "dist" })) }, name);
    const t = build({
        ".github/workflows/build.yml": up("Build"),
        ".github/workflows/unrelated.yml": up("Unrelated"),
        [D]: wf("push", {
            named: steps(uses(DW6, { workflow: "build.yml", name: "dist", path: "got" })),
            any: steps(uses(DW28, { run_id: "${{ github.event.workflow_run.id }}", path: "in" })),
        }),
    });
    const build1 = t.versions("artifact", "dist").find((v) => v.file === ".github/workflows/build.yml")!;
    const unrel = t.versions("artifact", "dist").find((v) => v.file === ".github/workflows/unrelated.yml")!;
    const files = (stepIdx: number) =>
        t.g.edges
            .filter((e) => e.rel === "WRITES" && e.from === t.step(D, stepIdx).id)
            .map((e) => [t.g.node(e.to).name, t.P(t.g.node(e.to).props).match]);

    it("names the producer workflow file: only its upload, with name + workflow evidence; v6 named: into path", () => {
        const rs = t.reads(t.step(D, 0).id, "artifact");
        expect(rs.map((r) => [r.to, r.match, r.source])).toEqual([[build1.id, "name+workflow", "summary"]]);
        expect(files(0)).toEqual([
            ["got/**", "name+workflow"],
            ["got/a.txt", "name+workflow"],
        ]);
    });

    it("run_id without workflow or name: every upload of other workflows; v28 without name: path/<artifact name>", () => {
        const rs = t.reads(t.step(D, 1).id, "artifact");
        expect(rs.map((r) => [r.to, r.match])).toEqual([
            [build1.id, "any-name"],
            [unrel.id, "any-name"],
        ]);
        expect([...new Set(files(1).map((x) => x[0]))]).toEqual(["in/dist/**", "in/dist/a.txt"]);
    });
});

describe("download-artifact destinations without a name", () => {
    const t = build({
        [W]: wf("push", {
            b: steps(run("echo 1 > dist/a.txt"), uses(UP7, { name: "dist", path: "dist" })),
            v8: ["    needs: b", ...steps(uses(DL8, { path: "out" }))],
            v4: ["    needs: b", ...steps(uses(DL4, { path: "out" }))],
        }),
    });
    const written = (i: number) =>
        t.g.edges.filter((e) => e.rel === "WRITES" && e.from === t.step(W, i).id).map((e) => t.g.node(e.to).name);

    it("v8: path itself (exactly one artifact) or path/<name> (DA3); v4: always path/<name> (S1.1)", () => {
        expect(written(2)).toEqual(["out/**", "out/a.txt", "out/dist/**", "out/dist/a.txt"]);
        expect(written(3)).toEqual(["out/dist/**", "out/dist/a.txt"]);
    });
});

describe("upload paths and entry layout (UA1, UA2)", () => {
    const t = build({
        [W]: wf("push", {
            b: steps(
                run("echo 1 > dist/a.js\necho 2 > meta/info.txt\necho 3 > dist/.env.local"),
                uses(UP7, { name: "multi", path: "|\n            dist/\n            meta/info.txt" }),
                uses(UP7, { name: "single", path: "meta/info.txt" }),
                uses(UP7, { name: "hidden", path: "dist", "include-hidden-files": "true" })
            ),
            c: [
                "    needs: b",
                ...steps(
                    uses(DL8, { name: "multi", path: "m" }),
                    uses(DL8, { name: "single", path: "s" }),
                    uses(DL8, { name: "hidden", path: "h" })
                ),
            ],
        }),
    });
    const written = (i: number) =>
        t.g.edges.filter((e) => e.rel === "WRITES" && e.from === t.step(W, i).id).map((e) => t.g.node(e.to).name);

    it("lays several paths out from their common ancestor, a literal file from its directory, hidden files only when asked", () => {
        expect(written(4)).toEqual(["m/**", "m/dist/a.js", "m/meta/info.txt"]);
        expect(written(5)).toEqual(["s/**", "s/info.txt"]);
        expect(written(6)).toEqual(["h/**", "h/.env.local", "h/a.js"]);
        const into = (name: string) =>
            t.flowsInto(t.versions("artifact", name)[0].id).map((e) => t.g.node(e.from).name);
        expect(into("multi")).not.toContain("dist/.env.local");
        expect(into("hidden")).toContain("dist/.env.local");
    });

    // Fix B (B2): a template name may be the download's name: linked possibly (this test pinned "unmatched" before).
    it("links a symbolic artifact name to a named download its template may produce, possibly", () => {
        const s = build({
            [W]: wf("push", {
                b: [
                    "    strategy:",
                    "      matrix: { os: [a, b] }",
                    ...steps(uses(UP7, { name: "out-${{ matrix.os }}", path: "x" })),
                ],
                c: ["    needs: b", ...steps(uses(DL8, { name: "out-a" }), uses(DL8, { path: "all" }))],
            }),
        });
        const [sym] = s.versions("artifact", null).filter((v) => s.P(v.props).origin === undefined);
        expect(s.h.props(s.h.one("RunnerResource", { id: s.P(sym.props).resource })).symbolic).toBe(true);
        expect(s.reads(s.step(W, 1).id, "artifact").map((r) => [r.to, r.certainty, r.match])).toEqual([
            [sym.id, "possible", "template-compatible"],
        ]);
        expect(s.reads(s.step(W, 1).id, "artifact")[0].reason).toMatch(/template this name may instantiate/);
        expect(s.origins(s.step(W, 1).id)).toEqual([]);
        expect(s.reads(s.step(W, 2).id, "artifact").map((r) => [r.to, r.reason])).toEqual([
            [sym.id, "no static name: any artifact of the run"],
        ]);
    });
});

describe("actions/checkout", () => {
    const repoFiles = ["config.txt", "scripts/run.sh", "action.yml", "tools/x.sh"];
    const ACTION = [
        "name: a",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - run: echo a",
        "      shell: bash",
        "",
    ].join("\n");
    const t = build(
        {
            [W]: wf("pull_request_target", {
                plain: steps(
                    uses(CO, {}, ["        id: co"]),
                    run("cat config.txt"),
                    run('echo "${{ steps.co.outputs.commit }} ${{ steps.co.outputs.ref }}"')
                ),
                head: steps(
                    uses(CO, { ref: "${{ github.event.pull_request.head.sha }}", "persist-credentials": "false" }),
                    run("cat config.txt")
                ),
                based: steps(
                    uses(CO, {
                        ref: "${{ github.event.pull_request.head.sha }}",
                        path: "base",
                        "persist-credentials": "false",
                    }),
                    run("bash base/tools/x.sh")
                ),
                placed: steps(
                    uses(CO, { path: "test", token: "${{ secrets.BOT_TOKEN }}" }),
                    uses("./test"),
                    run("bash test/tools/x.sh")
                ),
            }),
            "action.yml": ACTION,
        },
        repoFiles
    );
    const co = (i: number) =>
        t
            .versions("checkout")
            .find((v) => t.g.edges.some((e) => e.rel === "WRITES" && e.from === t.step(W, i).id && e.to === v.id))!;

    it("records the revision: the triggering commit (snapshot assumed) or an expression ref (not assumed)", () => {
        expect(t.h.props(co(0))).toMatchObject({
            revision: "event",
            snapshot: "assumed",
            path: ".",
            source: "summary",
        });
        expect(t.h.props(co(3))).toMatchObject({
            revision: "expression",
            snapshot: "not-assumed",
            ref: "${{ github.event.pull_request.head.sha }}",
        });
        const [plain, head] = t.h.all("FileRead", { file: W }).filter((n) => t.h.props(n).path === "config.txt");
        expect(t.ends(plain.id)).toEqual(["checkout"]);
        expect(t.ends(head.id)).toEqual(["not-snapshot"]);
        expect(t.origin(head.id, "not-snapshot")!.end.detail).toMatch(
            /head\.sha \}\} \(expression\), not the analysed snapshot/
        );
    });

    it("hard negative: under path: base with an expression ref, base/... is never the snapshot's file", () => {
        const cmd = t.h.all("ShellCommand", { file: W }).find((c) => t.h.code(c) === "bash base/tools/x.sh")!;
        const [u] = t.h.out(cmd.id, "CALLS_SCRIPT");
        expect(u.type).toBe("UnresolvedReference");
        expect(t.g.out(u.id, "REFERS_TO")).toEqual([]);
        // (The script's own READ of the file, as an unresolved script, carries only its access.)
        const r = t.g.edges
            .filter((e) => e.rel === "READS" && e.from === cmd.id)
            .map((e) => t.P(e.props))
            .find((p) => p.snapshot);
        expect(r).toMatchObject({
            snapshot: "not-assumed",
            path: "tools/x.sh",
            reason: "checked out from ${{ github.event.pull_request.head.sha }}, not the snapshot",
        });
    });

    it("places the triggering commit's repository under path: ./test and test/x possibly are its files", () => {
        const local = t.step(W, 8);
        const [u] = t.h.out(local.id, "CALLS_ACTION");
        expect(u.type).toBe("UnresolvedReference");
        const [e] = t.g.out(u.id, "REFERS_TO");
        expect([t.g.node(e.to).type, t.g.node(e.to).file, t.P(e.props)]).toEqual([
            "Action",
            "action.yml",
            expect.objectContaining({
                resolution: "checkout-path",
                certainty: "possible",
                path: ".",
                checkout: co(7).id,
            }),
        ]);
        const cmd = t.h.all("ShellCommand", { file: W }).find((c) => t.h.code(c) === "bash test/tools/x.sh")!;
        const [s] = t.h.out(cmd.id, "CALLS_SCRIPT");
        expect(t.g.out(s.id, "REFERS_TO").map((x) => t.g.node(x.to).name)).toEqual(["tools/x.sh"]);
    });

    it("writes the token into <path>/.git/config unless persist-credentials is false, and removes it in post", () => {
        const configs = t.versions("file").filter((v) => v.name?.endsWith(".git/config"));
        expect(configs.map((v) => [v.name, t.h.props(v).credentials ?? "written"])).toEqual([
            [".git/config", "written"],
            [".git/config", "removed"],
            ["test/.git/config", "written"],
            ["test/.git/config", "removed"],
        ]);
        // The token input flows into the file (CO4); with the default token no node exists: recorded as a prop.
        const token = t.h.all("Argument").find((a) => a.name === "token")!;
        expect(t.flowsInto(configs[2].id).map((e) => [e.from, t.P(e.props).kind])).toEqual([[token.id, "transform"]]);
        expect(t.h.props(configs[0])).toMatchObject({
            token: "${{ github.token }} (default, R2)",
            rule: ["CO4", "CO5"],
        });
        expect(t.flowsInto(configs[0].id)).toEqual([]);
        expect(t.h.props(configs[1])).toMatchObject({ rule: ["CO6"], certainty: "conditional" });
    });

    it("documents the outputs: commit is a platform value, ref comes from the input (CO8)", () => {
        const echo = t.h.all("Script", { file: W }).find((s) => t.h.code(s).includes("outputs.commit"))!;
        const ends = t.f.trace({ to: [echo.id] }).paths.map((p) => [p.nodes[0].name, p.end.kind]);
        expect(ends).toContainEqual(["commit", "platform"]);
    });
});

describe("actions/cache", () => {
    const save = (key: string, path = "node_modules") => uses(CACHE, { path, key });
    const t = build({
        [W]: wf("pull_request_target", {
            s1: steps(save("deps-v1"), run("echo 1 > node_modules/x.js")),
            s2: steps(save("node-${{ runner.os }}-${{ hashFiles('package-lock.json') }}")),
        }),
        [D]: wf("push", {
            exact: steps(
                uses(RESTORE, { path: "node_modules", key: "deps-v1" }, ["        id: r"]),
                run("cat node_modules/x.js")
            ),
            prefix: steps(uses(RESTORE, { path: "node_modules", key: "other", "restore-keys": "deps-" })),
            tpl: steps(
                uses(RESTORE, {
                    path: "node_modules",
                    key: "node-${{ runner.os }}-${{ hashFiles('package-lock.json') }}",
                })
            ),
            unknown: steps(
                // Fix B (I1): `${{ github.sha }}` alone is now compatible with every key; this prefix is with none.
                uses(RESTORE, { path: "node_modules", key: "other-${{ github.sha }}" }),
                run("cat node_modules/y.js")
            ),
            hit: steps(
                uses(CACHE, { path: "vendor", key: "v" }, ["        id: c"]),
                run('echo "${{ steps.c.outputs.cache-hit }}"')
            ),
            only: steps(uses(SAVE, { path: "vendor", key: "v2" })),
        }),
    });
    const [deps] = t.versions("cache", "deps-v1");
    const tpl = t.versions("cache", "node-${{ runner.os }}-${{ hashFiles('package-lock.json') }}")[0];
    const restoreReads = (i: number) => t.reads(t.step(D, i).id, "cache");

    it("matches equal static keys (Phase 5 READS kept), restore-key prefixes and equal templates, possibly", () => {
        expect(restoreReads(0)).toEqual([
            {
                to: deps.id,
                access: t.step(D, 0).id,
                channel: "cache",
                certainty: "possible",
                reason: "cache scope depends on branch and key matching",
            },
        ]);
        expect(restoreReads(2).map((r) => [r.to, r.match])).toEqual([[deps.id, "prefix"]]);
        expect(restoreReads(3).map((r) => [r.to, r.match])).toEqual([[tpl.id, "same-template"]]);
        expect(t.h.props(t.h.one("RunnerResource", { id: t.P(tpl.props).resource }))).toMatchObject({
            template: true,
            source: "summary",
        });
        // The saved files reach the restored ones: s1's write flows into the job's read after the exact restore.
        const read = t.fileRead(D, "node_modules/x.js");
        const write = t.h.all("FileWrite", { file: W })[0];
        const p = t.f.trace({ from: [write.id], to: [read.id] }).paths[0];
        expect(p.certainty).toBe("possible");
        expect(p.edges.map((e) => e.match).filter(Boolean)).toEqual(["exact-key"]);
    });

    it("never links incompatible keys: the restored files get an explicit unknown origin", () => {
        expect(restoreReads(4)).toEqual([]);
        expect(t.origins(t.step(D, 4).id)).toEqual(["cache-unknown"]);
        expect(t.ends(t.fileRead(D, "node_modules/y.js").id)).toContain("cache-unknown");
    });

    it("saves in post on success and no exact hit (CA6), refused in the default branch's scope for some triggers (CA12)", () => {
        expect(t.h.props(deps)).toMatchObject({
            certainty: "possible",
            condition: "success() and the restore was not an exact primary-key hit",
            saveRefusedOn: ["pull_request_target"],
            rule: ["CA6", "R6", "CA12"],
        });
        const only = t.versions("cache", "v2")[0];
        expect(t.h.props(only)).toMatchObject({
            certainty: "definite",
            condition: "always attempted (the step's own if: decides)",
        });
        expect(t.h.props(only).saveRefusedOn).toBeUndefined();
        // The post save reads the job's files under the path (written after the restore step).
        expect([...new Set(t.flowsInto(deps.id).map((e) => t.g.node(e.from).name))].sort()).toEqual([
            "node_modules/**",
            "node_modules/x.js",
        ]);
    });

    it("documents cache-hit as a platform value (CA3)", () => {
        const echo = t.h.all("Script", { file: D }).find((s) => t.h.code(s).includes("cache-hit"))!;
        const [p] = t.f.trace({ to: [echo.id] }).paths.filter((x) => x.nodes[0].name === "cache-hit");
        expect(p.end).toMatchObject({ kind: "platform" });
        expect(p.end.detail).toMatch(/exact .*primary-key match.*unset on a miss/);
    });
});

describe("isolation and unsupported versions", () => {
    it("never connects files of unrelated jobs or artifacts of unrelated workflows", () => {
        const t = build({
            [W]: wf("push", {
                a: steps(run("echo 1 > dist/a.txt"), uses(UP7, { name: "dist", path: "dist" })),
                b: steps(run("cat dist/a.txt")),
            }),
            [D]: wf("push", { c: steps(uses(DL8, { name: "dist" }), run("cat a.txt")) }),
        });
        const w = t.h.all("FileWrite", { file: W })[0];
        expect(t.f.trace({ from: [w.id], to: [t.fileRead(W, "dist/a.txt").id] }).paths).toEqual([]);
        expect(t.f.trace({ from: [w.id], to: [t.fileRead(D, "a.txt").id] }).paths).toEqual([]);
        expect(t.reads(t.step(D, 0).id, "artifact")).toEqual([]);
        expect(t.origins(t.step(D, 0).id)).toEqual(["external"]);
    });

    it("gives unsupported versions no resource operations", () => {
        const t = build({
            [W]: wf("push", {
                a: steps(
                    uses("actions/upload-artifact@v3", { name: "dist", path: "dist" }),
                    uses("actions/cache@v2", { path: "x", key: "k" }),
                    uses("actions/checkout@v3"),
                    uses("dawidd6/action-download-artifact@v2", { workflow: "x.yml" })
                ),
            }),
        });
        expect(t.h.all("RunnerResource")).toEqual([]);
        for (const s of t.h.all("Step")) expect(t.g.out(s.id, "WRITES")).toEqual([]);
    });

    it("is deterministic, with summary provenance on new rows, allowed flow shapes and no dangling edges", () => {
        const files = {
            [W]: wf("push", {
                a: steps(uses(CO), run("echo 1 > dist/a.txt"), uses(UP7, { name: "dist", path: "dist" })),
                b: [
                    "    needs: a",
                    ...steps(uses(DL8, { name: "dist", path: "o" }), uses(CACHE, { path: "o", key: "k" })),
                ],
            }),
        };
        const t = build(files);
        const again = build(files).g;
        expect([...again.nodes.keys()]).toEqual([...t.g.nodes.keys()]);
        expect(again.edges).toEqual(t.g.edges);
        expect(t.g.dangling()).toEqual([]);
        for (const e of t.g.edges.filter((x) => x.rel === "FLOWS_TO")) {
            const [a, b] = [t.g.node(e.from), t.g.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
        }
        const models = new Set(t.h.all("ActionModel").map((m) => m.id));
        for (const n of t.h.all("ResourceVersion").filter((v) => t.h.props(v).source))
            expect(models.has(t.h.props(n).model as string)).toBe(true);
        const text = JSON.stringify([...t.g.nodes.values(), ...t.g.edges].map((x) => x.props)).toLowerCase();
        for (const w of ["attacker", "untrusted", "injection", "malicious", "poison"]) expect(text).not.toContain(w);
    });
});
