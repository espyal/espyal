// Test helpers: build fixture graphs in memory and look nodes up by type, name and relationship.
import { buildGraph, generate } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import type { NodeRow, Rel } from "../src/schema.js";

export const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;

export function repo() {
    const r = generate(`${FIXTURES}repo`);
    return { ...r, h: helpers(r.graph, r.sources) };
}

/** A one-file graph from inline YAML text. */
export function single(text: string, path = "input.yml") {
    const sources = [{ path, text }];
    const r = buildGraph(sources, "inline");
    return { ...r, sources, h: helpers(r.graph, sources) };
}

export function helpers(g: Graph, sources: { path: string; text: string }[]) {
    const all = (type: string, where: Partial<NodeRow> = {}) =>
        [...g.nodes.values()].filter(
            (n) => n.type === type && Object.entries(where).every(([k, v]) => n[k as keyof NodeRow] === v)
        );
    const one = (type: string, where: Partial<NodeRow> = {}) => {
        const r = all(type, where);
        if (r.length !== 1) throw new Error(`expected one ${type} ${JSON.stringify(where)}, got ${r.length}`);
        return r[0];
    };
    const out = (id: string, rel: Rel) => g.out(id, rel).map((e) => g.node(e.to));
    const into = (id: string, rel: Rel) =>
        g.edges.filter((e) => e.rel === rel && e.to === id).map((e) => g.node(e.from));
    const code = (n: NodeRow) => sources.find((s) => s.path === n.file)!.text.slice(n.startOffset!, n.endOffset!);
    const props = (n: NodeRow) => (n.props ? JSON.parse(n.props) : {});
    return { all, one, out, into, code, props };
}
