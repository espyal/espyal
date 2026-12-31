// The command models (src/tools): what each development tool runs because of a repository's configuration. Every case
// is a small invented repository, a command of its workflow, and the commands that must be reached, in order.
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import { isCommandConfig } from "../src/tools/registry.js";
import { CASES } from "./fixtures/commands/cases.js";

const WF = ".github/workflows/w.yml";
export function graphOf(files: Record<string, string>, run: string, limits = {}): Graph {
    const text = `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n${run.replace(/^/gm, "          ")}\n`;
    const all = new Map(Object.entries({ ...files, [WF]: text }));
    const sources = [...all].filter(([p]) => /\.(ya?ml|sh|js)$/.test(p)).map(([path, t]) => ({ path, text: t }));
    return buildGraph(sources, "x", [...all.keys()], new Map(), { read: (p) => all.get(p) ?? null, limits }).graph;
}
const props = (g: Graph, id: string) => JSON.parse(g.node(id).props ?? "{}");
/** `name [file:line] (not definite …): commands` of everything a workflow's commands resolve to, indented by depth. */
export function reached(g: Graph): string[] {
    const out: string[] = [];
    const inside = (id: string): string[] =>
        [...g.nodes.values()]
            .filter((n) => n.type === "ShellCommand" && (n.id === id || within(n.id) === id))
            .map((n) => n.id);
    const owner = new Map<string, string>();
    for (const e of g.edges) if (e.rel === "EXECUTES" || e.rel === "CONTAINS") owner.set(e.to, e.from);
    function within(id: string): string | undefined {
        for (let x = owner.get(id); x; x = owner.get(x))
            if (["BuildTarget", "Hook", "Script", "File"].includes(g.node(x).type)) return x;
        return undefined;
    }
    const line = (id: string) => {
        const p = props(g, id);
        return [g.node(id).name ?? "?", ...((p.args ?? []) as (string | null)[]).map((a) => a ?? "?")].join(" ");
    };
    const walk = (cmd: string, depth: number, seen: string[]) => {
        for (const e of g.out(cmd, "RESOLVES_TO")) {
            const t = g.node(e.to);
            const p = JSON.parse(e.props!);
            const marks = [
                p.resolution !== "definite" && p.resolution,
                p.isolated && "isolated",
                p.install && "install",
                p.cyclic && "cyclic",
                p.dir && p.dir !== "." && p.dir !== "?" && `in ${p.dir}`,
                t.type !== "UnresolvedReference" && props(g, t.id).reason,
            ].filter(Boolean);
            const cmds = inside(t.id).filter((c) => within(c) === t.id);
            const what =
                t.type === "UnresolvedReference" ? `? ${props(g, t.id).reason}` : `${t.name} [${t.file}:${t.line}]`;
            const text = `${"  ".repeat(depth)}${what}${marks.length ? ` (${marks.join(", ")})` : ""}`;
            out.push(cmds.length ? `${text}: ${cmds.map(line).join("; ")}` : text);
            if (!seen.includes(t.id)) for (const c of cmds) walk(c, depth + 1, [...seen, t.id]);
        }
    };
    const script = [...g.nodes.values()].find((n) => n.type === "Script")!.id;
    for (const c of inside(script)) walk(c, 0, []);
    return out;
}

describe("command models", () => {
    for (const [name, files, run, expected] of CASES)
        it(`${name}: ${run.split("\n")[0]}`, () => {
            const g = graphOf(files, run);
            expect(reached(g)).toEqual(expected);
            expect(g.dangling()).toEqual([]);
        });
    it("names every configuration file the models use", () => {
        const scripts = /\.sh$|gradlew$/;
        for (const [name, files] of CASES)
            for (const f of Object.keys(files))
                expect([name, f, isCommandConfig(f)]).toEqual([name, f, !scripts.test(f)]);
        for (const f of ["README.md", "src/index.ts", "a/b.sh", "docs/mise.md"]) expect(isCommandConfig(f)).toBe(false);
    });
});
