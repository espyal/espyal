// Test tools for the JavaScript semantic layer and data flow (Phase 6): graphs of inline sources or fixture
// directories, lookups by AST type and source text, exact flow paths through the context-sensitive trace, and the graph
// invariants every JavaScript test checks.
import { expect } from "vitest";
import { buildGraph, generate } from "../src/generate.js";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import type { Graph } from "../src/graph.js";
import type { Rel } from "../src/schema.js";
import { ALLOWED, helpers } from "./helpers.js";

const CALL_TYPES = ["CallExpression", "OptionalCallExpression", "NewExpression", "TaggedTemplateExpression"];

/** Graph and tools for inline sources (`a.js` when a string) or a fixture directory (`dir:` + absolute path). */
export function js(files: Record<string, string> | string, packages: Record<string, string> = {}) {
    let r;
    if (typeof files === "string" && files.startsWith("dir:")) r = generate(files.slice(4));
    else {
        const sources = Object.entries(typeof files === "string" ? { "a.js": files } : files).map(([path, text]) => ({
            path,
            text,
        }));
        r = { sources, ...buildGraph(sources, "x", undefined, new Map(Object.entries(packages))) };
    }
    return { ...r, ...tools(r.graph, r.sources) };
}

export function tools(g: Graph, sources: { path: string; text: string }[]) {
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const nodes = (layer: string, type: string, file?: string) =>
        h
            .all(type)
            .filter((n) => n.language === "javascript" && n.layer === layer && (!file || n.file!.endsWith(file)));
    const pick = (layer: string, type: string, code: string, i: number, file?: string) => {
        const n = nodes(layer, type, file).filter((x) => h.code(x) === code)[i];
        if (!n) throw new Error(`no ${layer} ${type} ${JSON.stringify(code)} #${i}${file ? ` in ${file}` : ""}`);
        return n;
    };
    /** The `i`-th JavaScript AST node of `type` whose source is `code` (optionally in a file ending with `file`). */
    const ast = (type: string, code: string, i = 0, file?: string) => pick("ast", type, code, i, file).id;
    /** The semantic node of `type` derived from the AST node with source `code`. */
    const sem = (type: string, code: string, i = 0, file?: string) => pick("semantic", type, code, i, file);
    const label = (id: string) => {
        const n = g.node(id);
        if (n.type === "Module") return `Module(${n.name})`;
        // Process nodes are derived from the module's Program: name them, not the whole module's text.
        if (["ProcessArgument", "EnvironmentEntry", "StandardStream"].includes(n.type)) return `${n.type}(${n.name})`;
        if (n.layer === "ast" || n.layer === "semantic") return `${n.type}(${h.code(n).replace(/\s+/g, " ").trim()})`;
        return `${n.type}(${n.name})`;
    };
    /** Edges of `rel` as `From(code) -> To(code)` (props appended when `withProps`), optionally only from `from`. */
    const rel = (r: Rel, o: { from?: string; to?: string; props?: boolean } = {}) =>
        g.edges
            .filter((e) => e.rel === r && (!o.from || e.from === o.from) && (!o.to || e.to === o.to))
            .filter((e) => g.node(e.from).language === "javascript" || g.node(e.to).language === "javascript")
            .map((e) => `${label(e.from)} -> ${label(e.to)}${o.props && e.props ? ` ${e.props}` : ""}`);
    const path = (a: string, b: string, context: string[] = []) =>
        f.trace({ from: [a], to: [b], context }).paths[0] ?? null;
    const kinds = (p: FlowPath | null) => p && p.edges.map((e) => `${e.kind}/${e.via}${e.call ? `/${e.call}` : ""}`);
    /** The nodes of a path as labels. */
    const steps = (p: FlowPath | null) => p && p.nodes.map((n) => label(n.id));
    const ends = (id: string) => [...new Set(f.trace({ from: [id] }).paths.map((p) => p.end.kind))].sort();
    /** Backward origins of `id`: "<end kind> <label of the origin>". */
    const origins = (id: string) =>
        f
            .trace({ to: [id] })
            .paths.map((p) => `${p.end.kind} ${label(p.nodes[0].id)}`)
            .sort();
    /** REFERS_TO of the `i`-th reference Identifier `name`: "<target type>(<target line>) <resolution>". */
    const ref = (name: string, i = 0, file?: string) => {
        const id = ast("Identifier", name, i, file);
        const out = g.out(id, "REFERS_TO");
        return out.map((e) => {
            const t = g.node(e.to);
            return `${t.type}${t.line === null ? "" : `@${t.line}`} ${JSON.parse(e.props!).resolution}`;
        });
    };
    return { h, f, g, ast, sem, label, rel, path, kinds, steps, ends, origins, ref };
}

/** Invariants of every JavaScript graph: no dangling edges, allowed and attributed flows, one REFERS_TO per reference
 * (none for names that are not references), one DERIVED_FROM per semantic node, an explanation for every call. */
export function invariants(g: Graph) {
    expect(g.dangling()).toEqual([]);
    for (const e of g.edges.filter((x) => x.rel === "FLOWS_TO")) {
        const [a, b] = [g.node(e.from), g.node(e.to)];
        expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
        const p = JSON.parse(e.props!);
        expect(p.kind && p.certainty && p.via, JSON.stringify(e)).toBeTruthy();
        if (p.call) expect(typeof p.site).toBe("string");
    }
    const refs = new Map<string, number>();
    for (const e of g.edges) if (e.rel === "REFERS_TO") refs.set(e.from, (refs.get(e.from) ?? 0) + 1);
    const derived = new Map<string, number>();
    for (const e of g.edges) if (e.rel === "DERIVED_FROM") derived.set(e.from, (derived.get(e.from) ?? 0) + 1);
    const accessed = new Set(
        g.edges
            .filter((e) => e.rel === "READS" && g.node(e.from).language === "javascript")
            .map((e) => JSON.parse(e.props!).access)
    );
    const bindings = new Set(
        [...g.nodes.values()]
            .filter((n) => n.type === "Variable" && n.language === "javascript")
            .flatMap((v) => g.out(v.id, "DERIVED_FROM").map((e) => e.to))
    );
    const calls = new Set(g.edges.filter((e) => e.rel === "CALLS").map((e) => e.from));
    for (const n of g.nodes.values()) {
        if (n.language !== "javascript") continue;
        if (n.type === "Identifier") {
            expect(refs.get(n.id) ?? 0, n.id).toBeLessThanOrEqual(1);
            if (accessed.has(n.id)) expect(refs.get(n.id), `read ${n.name} ${n.id}`).toBe(1);
            if (bindings.has(n.id)) expect(refs.get(n.id) ?? 0, `binding ${n.name}`).toBe(0);
        }
        if (n.layer === "semantic") expect(derived.get(n.id), `${n.type} ${n.id}`).toBe(1);
        if (n.layer === "ast" && CALL_TYPES.includes(n.type)) expect(calls.has(n.id), `call ${n.id}`).toBe(true);
    }
    // Member property names and object keys are not references.
    for (const e of g.edges)
        if (e.rel === "SON" && e.key === "property" && g.node(e.from).type === "MemberExpression") {
            const computed = JSON.parse(g.node(e.from).props ?? "{}").computed;
            if (!computed) expect(refs.get(e.to) ?? 0).toBe(0);
        }
}
