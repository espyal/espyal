// Configured commands in the shell engine: values that flow into and out of them, the runner's files, limits, cycles and
// source positions. The tools themselves are in tools-models.test.ts.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FlowGraph } from "../src/flow.js";
import { buildGraph, generate } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import { ALLOWED } from "./helpers.js";

const WF = ".github/workflows/w.yml";
/** The graph of `files` with a pull_request_target job of these steps (YAML list items). */
function build(files: Record<string, string>, steps: string[], limits = {}) {
    const body = steps.map((s) => `      ${s.replace(/\n/g, "\n      ")}`).join("\n");
    const wf = `on: pull_request_target\njobs:\n  j:\n    runs-on: ubuntu-latest\n    env:\n      TITLE: \${{ github.event.pull_request.title }}\n    steps:\n${body}\n`;
    const all = new Map(Object.entries({ ...files, [WF]: wf }));
    const sources = [...all].filter(([p]) => /\.(ya?ml|sh|js)$/.test(p)).map(([path, text]) => ({ path, text }));
    const g = buildGraph(sources, "x", [...all.keys()], new Map(), { read: (p) => all.get(p) ?? null, limits }).graph;
    expect(g.dangling()).toEqual([]);
    for (const e of g.edges)
        if (e.rel === "FLOWS_TO") {
            const [a, b] = [g.node(e.from), g.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
        }
    return { g, all, f: FlowGraph.fromGraph(g) };
}
const props = (g: Graph, id: string) => JSON.parse(g.node(id).props ?? "{}");
const command = (g: Graph, name: string, file: string) =>
    [...g.nodes.values()].find((n) => n.type === "ShellCommand" && n.name === name && n.file === file)!;
/** Whether the pull request's title reaches `id`. */
function tainted({ g, f }: ReturnType<typeof build>, id: string) {
    const from = [...g.nodes.values()].filter((n) => n.type === "ContextProperty" && n.name?.endsWith("title"));
    expect(from.length).toBe(1);
    return f.trace({ from: from.map((n) => n.id), to: [id] }).paths.length > 0;
}
const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });

describe("values and configured commands", () => {
    it("carries the environment into a package script", () => {
        const r = build({ "package.json": pkg({ a: 'eval "$TITLE"', b: 'eval "$OTHER"' }) }, [
            "- run: npm run a; npm run b",
        ]);
        const [a, b] = [...r.g.nodes.values()].filter((n) => n.type === "ShellCommand" && n.name === "eval");
        expect([tainted(r, a.id), tainted(r, b.id)]).toEqual([true, false]);
    });
    it("carries arguments, the environment and output through npm, make and a script file", () => {
        const r = build(
            {
                "package.json": pkg({ build: "make deploy" }),
                Makefile: 'deploy:\n\t./run.sh "$$TITLE"\n',
                "run.sh": '#!/bin/sh\necho "$1"\n',
            },
            ['- run: |\n    V=$(npm run build)\n    eval "$V"']
        );
        expect(tainted(r, command(r.g, "eval", WF).id)).toBe(true);
    });
    it("splices make variables, just parameters and build arguments into the command text", () => {
        const r = build(
            {
                Makefile: "TAG = none\nship:\n\tship-it $(TAG)\nsafe:\n\tsafe-it $(TAG)\n",
                justfile: "greet name:\n    greet-it {{name}}\n",
                Dockerfile: 'FROM a\nARG T\nARG U\nRUN build-it "$T"\nRUN other-it "$U" "$TITLE"\n',
            },
            [
                '- run: make ship TAG="$TITLE" && make safe',
                '- run: just greet "$TITLE"',
                '- run: docker build --build-arg "T=$TITLE" --build-arg U=1 .',
            ]
        );
        const into = (name: string, file: string) => {
            const cmd = command(r.g, name, file);
            const spliced = [...r.g.nodes.values()].filter(
                (n) => n.type === "Interpolation" && n.file === file && n.line === cmd.line
            );
            return [cmd, ...spliced].some((n) => tainted(r, n.id));
        };
        expect(into("ship-it", "Makefile")).toBe(true);
        expect(into("safe-it", "Makefile")).toBe(false);
        expect(into("greet-it", "justfile")).toBe(true);
        expect(into("build-it", "Dockerfile")).toBe(true);
        // A container has only the build arguments it is given, none of the job's environment.
        expect(into("other-it", "Dockerfile")).toBe(false);
    });
    it("passes the arguments after -- to the end of a package script", () => {
        const r = build({ "package.json": pkg({ a: "first && last --x" }) }, ['- run: npm run a -- "$TITLE"']);
        expect(tainted(r, command(r.g, "last", "package.json").id)).toBe(true);
        expect(tainted(r, command(r.g, "first", "package.json").id)).toBe(false);
    });
    it("reads the runner's files written by a configured command, in order", () => {
        const r = build({ "package.json": pkg({ prea: "true", a: 'echo "V=$TITLE" >> "$GITHUB_ENV"' }) }, [
            "- run: npm run a",
            '- run: eval "$V"',
        ]);
        expect(tainted(r, command(r.g, "eval", WF).id)).toBe(true);
    });
    it("keeps a container's runner files and working directory out of the job's", () => {
        const r = build({ Dockerfile: 'FROM a\nARG TITLE\nRUN echo "V=$TITLE" >> "$GITHUB_ENV"\n' }, [
            "- run: docker build --build-arg TITLE .",
            '- run: eval "$V"',
        ]);
        expect(tainted(r, command(r.g, "eval", WF).id)).toBe(false);
    });
    it("links files between commands and steps: curl -o, cp, mv, jq", () => {
        const r = build({}, [
            '- run: echo "$TITLE" > a.txt && cp a.txt b.txt',
            "- run: mv b.txt c.txt",
            '- run: eval "$(jq -r .x c.txt)"',
            "- run: curl -fsSLo tool.sh https://example.com/x",
        ]);
        expect(tainted(r, command(r.g, "eval", WF).id)).toBe(true);
        const w = [...r.g.nodes.values()].filter((n) => n.type === "FileWrite").map((n) => props(r.g, n.id).path);
        expect(w).toEqual(["a.txt", "b.txt", "c.txt", "tool.sh"]);
    });
    it("does not read the names, scripts and options of a filter as files", () => {
        const r = build({}, [
            "- run: |\n    grep -c x a\n    sed -i s/a/b/ f\n    jq --arg k v .x\n    awk '{print}' v=1 in.txt\n    head -n 5 h.txt",
        ]);
        const reads = [...r.g.nodes.values()].filter((n) => n.type === "FileRead").map((n) => props(r.g, n.id).path);
        expect(reads).toEqual(["in.txt", "h.txt"]);
    });
});

describe("the graph of configured commands", () => {
    it("resolves the hooks of a checked-out pull request, by a computed id", () => {
        const r = build(
            {
                "ci/hooks.yaml":
                    "repos:\n  - repo: local\n    hooks:\n      - { id: gen, name: g, language: system, entry: ./tools/gen.sh }\n  - repo: https://example.com/h\n    rev: v1\n    hooks: [{ id: format }]\n",
                "tools/gen.sh": "echo gen\n",
            },
            [
                "- uses: actions/checkout@v4\n  with: { ref: '${{ github.event.pull_request.head.sha }}' }",
                "- run: pre-commit run ${{ matrix.check }} --config ci/hooks.yaml",
            ]
        );
        const cmd = command(r.g, "pre-commit", WF);
        expect(props(r.g, cmd.id).effects).toEqual(["runs-configuration"]);
        expect(r.g.out(cmd.id, "CONFIGURED_BY").map((e) => r.g.node(e.to).name)).toEqual(["ci/hooks.yaml"]);
        const to = r.g.out(cmd.id, "RESOLVES_TO").map((e) => [r.g.node(e.to).name, JSON.parse(e.props!).resolution]);
        expect(to).toEqual([
            ["gen", "possible"],
            ["format", "possible"],
        ]);
        // The configuration is read from the pull request's checkout, not from the analysed files.
        const reads = r.g.out(cmd.id, "READS").map((e) => JSON.parse(e.props!));
        expect(reads.map((p) => p.path)).toContain("ci/hooks.yaml");
        expect(reads.every((p) => String(p.reason).startsWith("checked out from"))).toBe(true);
        const hook = r.g.node(r.g.out(cmd.id, "RESOLVES_TO")[1].to);
        expect(r.g.out(hook.id, "REFERS_TO").map((e) => props(r.g, e.to))).toEqual([
            expect.objectContaining({ ref: "v1" }),
        ]);
    });
    it("gives commands of a configuration file their own source position", () => {
        const text = '{\n  "scripts": {\n    "a": "echo \\"x\\" && tool --y",\n    "b": "npm run a"\n  }\n}\n';
        const { g } = build({ "package.json": text }, ["- run: npm run b"]);
        const c = command(g, "tool", "package.json");
        expect([c.line, c.col]).toEqual([3, text.split("\n")[2].indexOf("tool")]);
        expect(text.slice(c.startOffset!, c.endOffset!)).toBe("tool --y");
    });
    it("cuts cycles and marks them", () => {
        const { g } = build(
            { "package.json": pkg({ a: "npm run b", b: "make a", c: "echo c" }), Makefile: "a:\n\tnpm run a\n" },
            ["- run: npm run a && npm run c"]
        );
        const cyclic = g.edges
            .filter((e) => e.rel === "RESOLVES_TO")
            .map((e) => `${g.node(e.from).file} ${g.node(e.to).name} ${JSON.parse(e.props!).cyclic ?? false}`);
        expect(cyclic.sort()).toEqual([
            `${WF} a false`,
            `${WF} c false`,
            "Makefile a true",
            "package.json a true",
            "package.json b true",
        ]);
    });
    it("stops at the configured depth and number of commands, and says so", () => {
        const scripts = Object.fromEntries([...Array(8)].map((_, i) => [`s${i}`, i < 7 ? `npm run s${i + 1}` : "end"]));
        const at = (limits: object) => {
            const { g } = build({ "package.json": pkg(scripts) }, ["- run: npm run s0"], limits);
            const nodes = [...g.nodes.values()];
            return {
                targets: nodes.filter((n) => n.type === "BuildTarget").length,
                limits: nodes.filter((n) => n.type === "Diagnostic").map((n) => props(g, n.id).code ?? n.name),
                open: nodes.filter((n) => n.type === "UnresolvedReference").map((n) => props(g, n.id).reason),
            };
        };
        expect(at({})).toEqual({ targets: 8, limits: [], open: [] });
        const cut = { limits: ["COMMAND_ANALYSIS_LIMIT"], open: ["limit reached"] };
        expect(at({ maxCommandDepth: 3 })).toEqual({ targets: 3, ...cut });
        expect(at({ maxCommandTargets: 5 })).toEqual({ targets: 5, ...cut });
    });
    it("is the same for every run", () => {
        const files = {
            "package.json": pkg({ a: "make x", b: "npm run a" }),
            Makefile: "x: y\n\techo x\ny:\n\techo y\n",
        };
        const once = () => {
            const { g } = build(files, ["- run: npm run b && npm run a"]);
            return JSON.stringify([[...g.nodes.values()], g.edges]);
        };
        expect(once()).toBe(once());
    });
    it("reads a repository from disk without running anything of it", () => {
        const dir = mkdtempSync(join(tmpdir(), "espyal-tools-"));
        const mark = join(dir, "ran");
        writeFileSync(join(dir, "package.json"), pkg({ preinstall: `touch ${mark}`, a: `touch ${mark}` }));
        writeFileSync(join(dir, "Makefile"), `X := $(shell touch ${mark})\nall:\n\ttouch ${mark}\n`);
        mkdirSync(join(dir, ".github/workflows"), { recursive: true });
        const steps = "      - run: npm ci && npm run a && make\n";
        writeFileSync(join(dir, WF), `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${steps}`);
        const { sources, graph } = generate(dir);
        expect(existsSync(mark)).toBe(false);
        expect(graph.edges.filter((e) => e.rel === "RESOLVES_TO").length).toBe(3);
        // The configuration files that are in the graph have their text in the database.
        expect(sources.map((s) => s.path).sort()).toEqual([WF, "Makefile", "package.json"]);
    });
});
