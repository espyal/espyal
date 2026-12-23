// Phase 5, part B: files across the steps of a job (workspace, RUNNER_TEMP), path resolution (working directory, cd,
// shell files run from several directories), initial versions, composite actions, artifacts and caches, and the
// `graph resources` / stats output. Benign fixtures only: build outputs, version files, generated configuration.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resources, stats } from "../src/commands.js";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import { buildGraph } from "../src/generate.js";
import { GraphDb } from "../src/store.js";
import { ALLOWED, helpers } from "./helpers.js";

const WF = ".github/workflows/w.yml";
const ACTION = ".github/actions/gen/action.yml";

function build(files: Record<string, string>, paths?: string[]) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const r = buildGraph(sources, "x", paths && [...paths, ...sources.map((s) => s.path)]);
    const g = r.graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const at = (type: string, file: string, code: string, i = 0) => {
        const n = h.all(type, { file }).filter((x) => h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file} #${i}`);
        return n.id;
    };
    const path = (a: string, b: string, context: string[] = []) =>
        f.trace({ from: [a], to: [b], context }).paths[0] ?? null;
    const types = (p: FlowPath | null) => p && p.nodes.map((n) => n.type);
    const res = (kind: string) => h.all("RunnerResource").filter((n) => h.props(n).kind === kind);
    /** File resources as "base:name" (symbolic: "base:?"). */
    const fileNames = () => res("file").map((n) => `${h.props(n).base}:${n.name ?? "?"}`);
    const versionsOf = (id: string) => h.out(id, "DECLARES");
    const file = (name: string) => res("file").find((n) => n.name === name)!;
    /** Version ids READ by the FileRead / command `id`. */
    const seen = (id: string) =>
        h
            .out(id, "READS")
            .filter((n) => n.type === "ResourceVersion")
            .map((n) => n.id);
    return { ...r, g, h, f, at, path, types, res, fileNames, versionsOf, file, seen, sources };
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

describe("workspace files across the steps of a job", () => {
    const t = build({
        [WF]: wf(
            run('echo "$(git describe --tags)" > version.txt'),
            run('V=$(cat version.txt)\necho "$V" > release.txt\nR=$(cat release.txt)'),
            run("echo fixed > version.txt\ncat version.txt > final.txt")
        ),
    });
    const value = t.at("CmdSubst", WF, "$(git describe --tags)");
    const read = (i: number) => t.at("FileRead", WF, "version.txt", i);

    it("flows from the write in step 1 through the version into the read in step 2", () => {
        const p = t.path(value, t.at("Assign", WF, "V=$(cat version.txt)"))!;
        expect(t.types(p)).toEqual([
            "CmdSubst",
            "DblQuoted",
            "Word",
            "StandardStream",
            "FileWrite",
            "ResourceVersion",
            "FileRead",
            "StandardStream",
            "StandardStream",
            "CmdSubst",
            "Word",
            "Assign",
        ]);
        expect(p.edges.slice(4, 6).map((e) => [e.kind, e.via, e.channel, e.certainty])).toEqual([
            ["value", "FILE", "file", "definite"],
            ["value", "FILE", "file", "definite"],
        ]);
        const v = t.g.node(p.nodes[5].id);
        expect(t.h.props(v)).toMatchObject({ content: "known", certainty: "definite", after: t.h.all("Step")[0].id });
        expect(t.h.props(t.file("version.txt"))).toEqual({ kind: "file", scope: t.h.one("Job").id, base: "workspace" });
        expect(t.h.into(v.id, "WRITES").map((n) => n.type)).toEqual(["FileWrite"]);
        expect(t.seen(read(0))).toEqual([v.id]);
    });

    it("reads a file written earlier in the same step", () => {
        const [v] = t.versionsOf(t.file("release.txt").id);
        expect(t.seen(t.at("FileRead", WF, "release.txt"))).toEqual([v.id]);
        expect(t.path(value, t.at("Assign", WF, "R=$(cat release.txt)"))).not.toBeNull();
    });

    it("kills the earlier version with an unconditional truncating rewrite (hard negative)", () => {
        const [first, second] = t.versionsOf(t.file("version.txt").id);
        expect(t.seen(read(1))).toEqual([second.id]);
        expect(t.path(value, read(1))).toBeNull();
        expect(t.path(value, t.at("FileWrite", WF, "> final.txt"))).toBeNull();
        expect(t.h.out(first.id, "PRECEDES").map((n) => n.id)).toEqual([second.id]);
        expect(t.f.boundary(t.versionsOf(t.file("final.txt").id)[0].id, "forward").kind).toBe("file-state");
    });
});

describe("appends, conditions and jobs", () => {
    it("keeps the earlier content in an append: earlier version and written text both flow into the new one", () => {
        const t = build({
            [WF]: wf(
                run('echo "commit=$(git rev-parse HEAD)" > build.env'),
                run('echo "date=$(date +%F)" >> build.env'),
                run("cat build.env > out.txt"),
                run('echo "arch=$(uname -m)" >> build.env', ["        if: runner.os == 'Linux'"]),
                run("cat build.env > out2.txt")
            ),
        });
        const [, second, third] = t.versionsOf(t.file("build.env").id);
        const into = (id: string) =>
            t.g.edges
                .filter((e) => e.rel === "FLOWS_TO" && e.to === id)
                .map((e) => [t.g.node(e.from).type, JSON.parse(e.props!).kind]);
        expect(into(second.id)).toEqual([
            ["FileWrite", "interpolate"],
            ["ResourceVersion", "interpolate"],
        ]);
        const commit = t.at("CmdSubst", WF, "$(git rev-parse HEAD)");
        const date = t.at("CmdSubst", WF, "$(date +%F)");
        const out = t.at("FileWrite", WF, "> out.txt");
        expect(t.path(commit, out)).not.toBeNull();
        expect(t.path(date, out)).not.toBeNull();
        // The conditional append: either the earlier version or the appended one (both possible).
        const r = t.at("FileRead", WF, "build.env", 1);
        expect(t.seen(r)).toEqual([second.id, third.id]);
        const certainties = t.g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.to === r)
            .map((e) => JSON.parse(e.props!).certainty);
        expect(certainties).toEqual(["possible", "possible"]);
        expect(t.h.props(third).certainty).toBe("conditional");
    });

    it("never lets another job see the file (hard negative)", () => {
        const t = build({
            [WF]: workflow([
                ...job("a", run('echo "$(git describe)" > version.txt')),
                ...job("b", run("cat version.txt > copy.txt"), ["    needs: a"]),
            ]).join("\n"),
        });
        expect(t.path(t.at("CmdSubst", WF, "$(git describe)"), t.at("FileRead", WF, "version.txt"))).toBeNull();
        expect(t.res("file")).toHaveLength(3); // a's version.txt; b's version.txt (initial) and copy.txt
        // Job b's version.txt is its own resource: only its job-start content (snapshot absent: not in the repository).
        const [, inB] = t.res("file").filter((n) => n.name === "version.txt");
        expect(t.h.props(inB).scope).toBe(t.h.all("Job")[1].id);
        const [init] = t.versionsOf(inB.id);
        expect(t.h.props(init)).toEqual({
            resource: inB.id,
            order: -1,
            certainty: "definite",
            content: "initial",
            assumption: "assumed-checkout",
            reason: "not in the repository: absent at job start unless created outside the analysed steps",
        });
    });

    it("shares RUNNER_TEMP between the steps of a job", () => {
        const t = build({
            [WF]: wf(
                run('git rev-parse HEAD > "$RUNNER_TEMP/sha"'),
                run('SHA=$(cat "$RUNNER_TEMP/sha")\ncat ~/.npmrc')
            ),
        });
        expect(t.fileNames()).toEqual(["runner-temp:sha", "home:.npmrc"]);
        const read = t.at("FileRead", WF, '"$RUNNER_TEMP/sha"');
        expect(t.seen(read)).toEqual(t.versionsOf(t.file("sha").id).map((n) => n.id));
        expect(t.path(t.at("FileWrite", WF, '> "$RUNNER_TEMP/sha"'), read)).not.toBeNull();
        const [home] = t.versionsOf(t.file(".npmrc").id);
        expect(t.h.props(home)).toMatchObject({ content: "initial" });
        expect(t.h.props(home)).not.toHaveProperty("snapshot");
        expect(t.f.boundary(home.id, "backward").kind).toBe("initial-file");
    });
});

describe("path resolution", () => {
    it("resolves a relative path against working-directory (hard negative: root out.txt is another file)", () => {
        const t = build({
            [WF]: wf(
                run('echo "$(date +%s)" > out.txt', ["        working-directory: sub"]),
                run("cat out.txt > a.txt\ncat sub/out.txt > b.txt")
            ),
        });
        const value = t.at("CmdSubst", WF, "$(date +%s)");
        expect(t.fileNames()).toEqual([
            "workspace:sub/out.txt",
            "workspace:out.txt",
            "workspace:a.txt",
            "workspace:b.txt",
        ]);
        expect(t.path(value, t.at("FileWrite", WF, "> a.txt"))).toBeNull();
        expect(t.path(value, t.at("FileWrite", WF, "> b.txt"))).not.toBeNull();
        expect(t.h.props(t.versionsOf(t.file("out.txt").id)[0]).content).toBe("initial");
    });

    it("follows a static cd, and gives a computed cd a symbolic resource that reaches nothing (hard negative)", () => {
        const t = build({
            [WF]: wf(
                run('cd dist && echo "$(git describe)" > manifest.txt\ncd "$D"\necho "$(date)" > manifest.txt'),
                run("cat dist/manifest.txt > a.txt\ncat manifest.txt > b.txt")
            ),
        });
        expect(t.fileNames()).toEqual([
            "workspace:dist/manifest.txt",
            "unknown:?",
            "workspace:a.txt",
            "workspace:manifest.txt",
            "workspace:b.txt",
        ]);
        const sym = t.res("file").find((n) => n.name === null)!;
        expect(t.h.props(sym)).toMatchObject({ symbolic: true, reason: "working directory unknown" });
        const date = t.at("CmdSubst", WF, "$(date)");
        for (const w of ["> a.txt", "> b.txt"]) expect(t.path(date, t.at("FileWrite", WF, w))).toBeNull();
        expect(t.path(t.at("CmdSubst", WF, "$(git describe)"), t.at("FileWrite", WF, "> a.txt"))).not.toBeNull();
        expect(t.f.boundary(t.versionsOf(sym.id)[0].id, "forward").kind).toBe("file-state");
    });

    it("resolves a command-less read $(<file) in the directory of the command that holds it", () => {
        const t = build({
            [WF]: wf(
                run('echo "$(date)" > n.txt'),
                run('echo "$(<n.txt)" > a.txt\ncd sub\necho "$(<../n.txt)" > b.txt\necho "$(cd x; <n.txt)" > c.txt')
            ),
        });
        const date = t.at("CmdSubst", WF, "$(date)");
        expect(t.path(date, t.at("FileWrite", WF, "> a.txt"))).not.toBeNull();
        expect(t.path(date, t.at("FileWrite", WF, "> b.txt"))).not.toBeNull();
        expect(t.fileNames()).toContain("unknown:?"); // after a cd inside the substitution: unknown (hard negative)
        expect(t.path(date, t.at("FileWrite", WF, "> c.txt"))).toBeNull();
    });

    it("resolves a path held in a variable from a positional parameter to the invoking command's argument", () => {
        const t = build({
            [WF]: wf(
                run('echo "$(date)" > "$RUNNER_TEMP/m/meta.env"\necho "$(date)" > meta.env'),
                run('bash scripts/load.sh "$RUNNER_TEMP/m/meta.env"\nbash scripts/load.sh meta.env')
            ),
            "scripts/load.sh": '#!/bin/bash\nf="$1"\nwhile read -r l; do echo "$l" >> "$GITHUB_ENV"; done < "$f"\n',
        });
        const env = t.h.all("FileWrite", { file: "scripts/load.sh" })[0].id;
        const [first, second] = t.h.all("CmdSubst", { file: WF }).map((n) => n.id);
        expect(t.seen(t.h.all("FileRead", { file: "scripts/load.sh" })[0].id)).toHaveLength(2);
        expect(t.path(first, env)).not.toBeNull();
        // A relative argument depends on the directory the script runs in: not resolved here (hard negative).
        expect(t.path(second, env)).toBeNull();
    });

    it("models docker login's credential file in the home directory, fed by --password-stdin and -p", () => {
        const t = build({
            [WF]: wf(
                run('echo "$(date)" | docker login r.example -u ci --password-stdin\ndocker login -p "$(date +%N)" r2'),
                run("cat ~/.docker/config.json > copy.json\ndocker logout")
            ),
        });
        expect(t.fileNames()).toContain("home:.docker/config.json");
        const write = t.h.all("FileWrite").filter((n) => t.h.props(n).fixed);
        expect(write).toHaveLength(2);
        expect(t.path(t.at("CmdSubst", WF, "$(date)"), write[0].id)).not.toBeNull();
        // The second login rewrites the file: only its credential is in the later read.
        expect(t.path(t.at("CmdSubst", WF, "$(date +%N)"), t.at("FileWrite", WF, "> copy.json"))).not.toBeNull();
        expect(t.path(t.at("CmdSubst", WF, "$(date)"), t.at("FileWrite", WF, "> copy.json"))).toBeNull();
    });

    it("never invents a path outside the workspace", () => {
        const t = build({ [WF]: wf(run('echo a > ../up.txt\necho b > /tmp/abs.txt\necho c > "$X/x.txt"')) });
        expect(t.fileNames()).toEqual(["unknown:?", "absolute:/tmp/abs.txt", "unknown:?"]);
        expect(t.res("file").map((n) => t.h.props(n).reason ?? null)).toEqual([
            "path leaves the workspace directory",
            null,
            "path not static",
        ]);
    });

    it("gives a shell file run from two directories one resource per start, each read in its own context", () => {
        const gen = "scripts/gen.sh";
        const t = build({
            [WF]: wf(
                run('../scripts/gen.sh "${{ inputs.v }}"', ["        working-directory: a"]),
                run("../scripts/gen.sh fixed", ["        working-directory: b"])
            ),
            [gen]: '#!/bin/bash\necho "$1" > out.txt\nV=$(cat out.txt)\necho "$V" > copy.txt\n',
        });
        expect(t.fileNames()).toEqual([
            "workspace:a/out.txt",
            "workspace:a/copy.txt",
            "workspace:b/out.txt",
            "workspace:b/copy.txt",
        ]);
        const sites = t.h.all("ShellCommand", { file: WF }).map((n) => n.id);
        const write = t.at("FileWrite", gen, "> out.txt");
        const into = t.g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.from === write)
            .map((e) => JSON.parse(e.props!).site);
        expect(into).toEqual(sites);
        const input = t.h.one("Input", { name: "v" }).id;
        const v = (name: string) => t.versionsOf(t.file(name).id)[0].id;
        expect(
            t
                .path(input, v("a/copy.txt"))!
                .edges.filter((e) => e.call)
                .map((e) => [e.call, e.site])
        ).toEqual([
            ["enter", sites[0]],
            ["exit", sites[0]],
            ["enter", sites[0]],
            ["exit", sites[0]],
        ]);
        // Hard negatives: invocation a's value never reaches b's files.
        expect(t.path(input, v("b/out.txt"))).toBeNull();
        expect(t.path(input, v("b/copy.txt"))).toBeNull();
    });
});

describe("initial versions, source and composite actions", () => {
    it("links a read of a repository file to its File, and a missing file to nothing", () => {
        const t = build({ [WF]: wf(run("V=$(cat VERSION)\nC=$(cat missing.cfg)\nsource ./VERSION")) }, ["VERSION"]);
        const [repo] = t.versionsOf(t.file("VERSION").id);
        expect(t.h.props(repo)).toMatchObject({
            content: "initial",
            snapshot: t.h.one("File", { name: "VERSION" }).id,
            assumption: "assumed-checkout",
        });
        const [missing] = t.versionsOf(t.file("missing.cfg").id);
        expect(t.h.props(missing)).toMatchObject({ content: "initial" });
        expect(t.h.props(missing)).not.toHaveProperty("snapshot");
        expect(t.f.boundary(missing.id, "backward").detail).toMatch(/not in the repository/);
        // `source` of a file Phase 4 leaves unresolved: a READ only, no value flow.
        const src = t.h.one("ShellCommand", { name: "source" }).id;
        expect(t.seen(src)).toEqual([repo.id]);
        expect(
            t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === src && t.g.node(e.from).type === "ResourceVersion")
        ).toEqual([]);
    });

    it("records the READ of a written RUNNER_TEMP file by source", () => {
        const t = build({
            [WF]: wf(run('echo "export MODE=fast" > "$RUNNER_TEMP/env.sh"'), run('source "$RUNNER_TEMP/env.sh"')),
        });
        const [v] = t.versionsOf(t.file("env.sh").id);
        expect(t.seen(t.h.one("ShellCommand", { name: "source" }).id)).toEqual([v.id]);
    });

    it("records the READ of a RUNNER_TEMP file run as a script or by an interpreter, and not of a parsed one", () => {
        const t = build({
            [WF]: wf(
                run('echo "make" > "$RUNNER_TEMP/b.sh"\necho "print(1)" > "$RUNNER_TEMP/p.py"'),
                run('bash "$RUNNER_TEMP/b.sh"\npython3 "$RUNNER_TEMP/p.py"\nbash scripts/s.sh')
            ),
            "scripts/s.sh": "echo hi\n",
        });
        const [b] = t.versionsOf(t.file("b.sh").id);
        const [p] = t.versionsOf(t.file("p.py").id);
        const cmd = (name: string, i = 0) =>
            t.h.all("ShellCommand", { name }).filter((c) => t.h.props(c).kind !== "external")[i].id;
        expect(t.seen(cmd("bash"))).toEqual([b.id]);
        expect(t.seen(cmd("python3"))).toEqual([p.id]);
        expect(t.seen(cmd("bash", 1))).toEqual([]);
    });

    it("lets a composite action's file write reach the caller's later step, on return from the calling step", () => {
        const t = build({
            [WF]: wf(["      - uses: ./.github/actions/gen"], run("cat gen.conf > used.txt")),
            [ACTION]: [
                "name: gen",
                "runs:",
                "  using: composite",
                "  steps:",
                "    - shell: bash",
                '      run: echo "level=$(nproc)" > gen.conf',
                "",
            ].join("\n"),
        });
        const p = t.path(t.at("CmdSubst", ACTION, "$(nproc)"), t.at("FileWrite", WF, "> used.txt"))!;
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.via, e.site])).toEqual([
            ["exit", "FILE", t.h.all("Step", { file: WF })[0].id],
        ]);
        expect(t.h.props(t.file("gen.conf")).scope).toBe(t.h.one("Job").id);
    });
});

describe("artifacts and caches", () => {
    const t = build({
        [WF]: workflow([
            ...job("a", [
                "      - uses: actions/upload-artifact@v4",
                "        with:",
                "          name: dist",
                "          path: dist/",
                "          retention-days: 5",
                "      - uses: actions/cache/save@v4",
                "        with:",
                "          key: deps-v1",
                "          path: ~/.cache",
                "      - uses: actions/setup-node@v4",
            ]),
            ...job(
                "b",
                ["      - uses: actions/download-artifact@v4", "        with:", "          name: dist"],
                ["    needs: a"]
            ),
            ...job("c", [
                "      - uses: actions/download-artifact@v4",
                "        with:",
                "          name: dist",
                "      - uses: actions/cache/restore@v4",
                "        with:",
                "          key: deps-v1",
                "          restore-keys: deps-",
            ]),
        ]).join("\n"),
    });
    const steps = t.h.all("Step");
    const reads = (i: number) =>
        t.g.edges.filter((e) => e.rel === "READS" && e.from === steps[i].id).map((e) => JSON.parse(e.props!));

    it("models upload / download as WRITES and READS of an artifact resource, with content flow (Phase 7)", () => {
        const [art] = t.res("artifact");
        expect([art.name, t.h.props(art)]).toEqual([
            "dist",
            { kind: "artifact", scope: t.h.one("Workflow").id, basis: "documented-action" },
        ]);
        const [v] = t.versionsOf(art.id);
        expect(t.h.props(v)).toMatchObject({
            path: "dist/",
            "retention-days": "5",
            basis: "documented-action",
            lifecycle: "run",
            content: "unknown",
            certainty: "definite",
        });
        expect(t.h.into(v.id, "WRITES").map((n) => n.id)).toEqual([steps[0].id]);
        expect(reads(3)).toEqual([{ access: steps[3].id, channel: "artifact", certainty: "definite" }]);
        // Job c does not need a: possible.
        expect(reads(4)).toEqual([
            {
                access: steps[4].id,
                channel: "artifact",
                certainty: "possible",
                reason: "the downloading job does not need the uploading job: it may run first",
            },
        ]);
        // Phase 7 (UA1, DA3): the files under path flow into the artifact, and it into each download's files; the
        // summary's rows carry its provenance.
        const flows = t.g.edges.filter((e) => e.rel === "FLOWS_TO" && (e.from === v.id || e.to === v.id));
        expect(flows.map((e) => [e.to === v.id ? "in" : "out", t.g.node(e.to === v.id ? e.from : e.to).name])).toEqual([
            ["in", "dist/**"],
            ["out", "**"],
            ["out", "**"],
        ]);
        for (const e of flows) expect(JSON.parse(e.props!)).toMatchObject({ channel: "artifact", source: "summary" });
    });

    it("identifies a cache by its key in the repository scope, restored possibly", () => {
        const [cache] = t.res("cache");
        expect([cache.name, t.h.props(cache).scope]).toEqual(["deps-v1", t.h.one("Repository").id]);
        expect(reads(5)).toEqual([
            {
                access: steps[5].id,
                channel: "cache",
                certainty: "possible",
                reason: "cache scope depends on branch and key matching",
            },
        ]);
        expect(t.h.props(t.versionsOf(cache.id)[0])).toMatchObject({
            lifecycle: "repository-branch",
            path: "~/.cache",
        });
    });

    it("lets a download with run-id read the artifact another workflow uploads, possibly", () => {
        const c = build({
            [WF]: workflow(
                job("ci", ["      - uses: actions/upload-artifact@v4", "        with:", "          name: site"])
            ).join("\n"),
            ".github/workflows/deploy.yml": workflow(
                job("d", [
                    "      - uses: actions/download-artifact@v4",
                    "        with:",
                    "          name: site",
                    "          run-id: ${{ github.event.workflow_run.id }}",
                    "          github-token: ${{ github.token }}", // Phase 7: DA5, run-id counts only with a token
                    "      - uses: actions/download-artifact@v4",
                    "        with:",
                    "          name: site",
                ])
            ).join("\n"),
        });
        const [, own, same] = c.h.all("Step");
        const reads = (s: string) =>
            c.g.edges.filter((e) => e.rel === "READS" && e.from === s).map((e) => JSON.parse(e.props!).reason);
        expect(reads(own.id)).toEqual([
            "downloaded from another workflow run (run-id): any run that uploads this name",
        ]);
        // Without run-id: only this run's (this workflow's) artifacts (hard negative).
        expect(reads(same.id)).toEqual([]);
    });

    it("leaves other external actions opaque", () => {
        // Phase 7: the summarised actions' file sets (the upload's and save's paths, the downloads' destinations).
        expect(t.h.all("RunnerResource").map((n) => [t.h.props(n).kind, n.name])).toEqual([
            ["artifact", "dist"],
            ["cache", "deps-v1"],
            ["file", "dist/**"],
            ["file", ".cache/**"],
            ["file", "**"],
            ["file", "**"],
        ]);
        expect(t.g.out(steps[2].id, "WRITES")).toEqual([]);
    });
});

describe("unknown-variable boundary", () => {
    it("names the earlier steps that write GITHUB_ENV records of unknown name", () => {
        const t = build({ [WF]: wf(run('cat settings.env >> "$GITHUB_ENV"'), run('echo "$MODE" > mode.txt')) });
        const [p] = t.f.trace({ to: [t.at("ParamExp", WF, "$MODE")] }).paths;
        expect(p.end.kind).toBe("unknown-variable");
        expect(p.end.detail).toMatch(/earlier step\(s\) .* write GITHUB_ENV records whose names are not static/);
    });
});

describe("runner files graph integrity and inspection", () => {
    const files = {
        [WF]: workflow([
            ...job("build", [
                ...run('echo "$(git describe)" > version.txt\necho "x=1" >> "$GITHUB_ENV"', ["        id: s"]),
                ...run("cat version.txt > out.txt"),
                "      - uses: actions/upload-artifact@v4",
                "        with:",
                "          name: out",
            ]),
        ]).join("\n"),
    };
    const t = build(files);
    const dir = mkdtempSync(join(tmpdir(), "espyal-files-"));
    const dbPath = join(dir, "g.db");
    beforeAll(async () => {
        await GraphDb.write(dbPath, t.g, t.sources, {});
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("is deterministic, with allowed shapes and no dangling edges", () => {
        const again = buildGraph(t.sources, "x").graph;
        expect([...again.nodes.keys()]).toEqual([...t.g.nodes.keys()]);
        expect(again.edges).toEqual(t.g.edges);
        expect(t.g.dangling()).toEqual([]);
        for (const e of t.g.edges.filter((x) => x.rel === "FLOWS_TO")) {
            const [a, b] = [t.g.node(e.from), t.g.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
        }
    });

    it("lists resources with their versions, writers and readers, and counts them in stats", async () => {
        const db = await GraphDb.open(dbPath);
        try {
            const rs = await resources(db);
            expect(rs.map((r) => [r.kind, r.name, r.scope.type, r.versions.length])).toEqual([
                ["artifact", "out", "Workflow", 1],
                ["env", "x", "Job", 1],
                ["file", "out.txt", "Job", 1],
                ["file", "version.txt", "Job", 1],
            ]);
            const v = rs[3].versions[0];
            expect([
                v.certainty,
                v.content,
                v.writers.map((w) => [w.type, w.line]),
                v.readers.map((w) => w.type),
            ]).toEqual(["definite", "known", [["FileWrite", 10]], ["FileRead"]]);
            const s = await stats(db, dbPath);
            expect(s.runner).toEqual({
                resources: 4,
                byKind: { artifact: 1, env: 1, file: 2 },
                symbolic: 0,
                versions: 4,
                byContent: { known: 2, unknown: 2 },
                dropped: 0,
                records: { GITHUB_ENV: 1 },
            });
        } finally {
            await db.close();
        }
        const cli = execFileSync("npx", ["tsx", "src/cli.ts", "graph", "resources", dbPath], { encoding: "utf8" });
        expect(cli).toContain('file (workspace) "version.txt" in Job "build"');
        expect(cli).toMatch(
            /1\. after step "s": definite, content known\n {5}written by FileWrite .*w\.yml:10\n {5}read by FileRead/
        );
    });
});
