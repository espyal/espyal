// The in-memory graph that frontends and semantic passes build, before it is written to the database in one load.
import type { EdgeRow, Layer, NodeRow, Rel } from "./schema.js";

export type Loc = Pick<NodeRow, "startOffset" | "endOffset" | "line" | "col" | "endLine" | "endCol">;
export const NO_LOC: Loc = { startOffset: null, endOffset: null, line: null, col: null, endLine: null, endCol: null };

type NodeInit = {
    id: string;
    layer: Layer;
    language: string | null;
    type: string;
    file: string | null;
    loc?: Loc;
    name?: string | null;
    value?: string | null;
    props?: Record<string, unknown> | null;
};

export class Graph {
    readonly nodes = new Map<string, NodeRow>();
    readonly edges: EdgeRow[] = [];
    private readonly outIndex = new Map<string, EdgeRow[]>();

    addNode(n: NodeInit): string {
        if (this.nodes.has(n.id)) throw new Error(`espyal: duplicate node id ${n.id}`);
        // Drop undefined/null props so the JSON is stable and small.
        const props =
            n.props && Object.fromEntries(Object.entries(n.props).filter(([, v]) => v !== undefined && v !== null));
        this.nodes.set(n.id, {
            id: n.id,
            layer: n.layer,
            language: n.language,
            type: n.type,
            file: n.file,
            ...(n.loc ?? NO_LOC),
            name: n.name ?? null,
            value: n.value ?? null,
            props: props && Object.keys(props).length ? JSON.stringify(props) : null,
        });
        return n.id;
    }

    addEdge(
        rel: Rel,
        from: string,
        to: string,
        e: { key?: string; idx?: number; props?: Record<string, unknown> } = {}
    ) {
        const row: EdgeRow = {
            rel,
            from,
            to,
            key: e.key ?? null,
            idx: e.idx ?? null,
            props: e.props ? JSON.stringify(e.props) : null,
        };
        this.edges.push(row);
        let out = this.outIndex.get(from);
        if (!out) this.outIndex.set(from, (out = []));
        out.push(row);
    }

    /** Remove these edges (a later pass revising a binding an earlier pass made). */
    removeEdges(drop: ReadonlySet<EdgeRow>) {
        let k = 0;
        for (const e of this.edges) if (!drop.has(e)) this.edges[k++] = e;
        this.edges.length = k;
        for (const [id, list] of this.outIndex)
            this.outIndex.set(
                id,
                list.filter((e) => !drop.has(e))
            );
    }

    /** Outgoing edges of `id`, optionally of one relationship, in insertion order. */
    out(id: string, rel?: Rel): EdgeRow[] {
        const all = this.outIndex.get(id) ?? [];
        return rel ? all.filter((e) => e.rel === rel) : all;
    }

    node(id: string): NodeRow {
        const n = this.nodes.get(id);
        if (!n) throw new Error(`espyal: no node ${id}`);
        return n;
    }

    props(id: string): Record<string, unknown> {
        const p = this.node(id).props;
        return p ? JSON.parse(p) : {};
    }

    /** Edges whose endpoints are not nodes of this graph. Empty for a well-formed graph. */
    dangling(): EdgeRow[] {
        return this.edges.filter((e) => !this.nodes.has(e.from) || !this.nodes.has(e.to));
    }
}

/** The EnvVar nodes that scope each step, job or workflow, by its id. One pass over the edges: ask once, not per step. */
export function envVars(g: Graph): Map<string, NodeRow[]> {
    const out = new Map<string, NodeRow[]>();
    for (const e of g.edges) {
        if (e.rel !== "SCOPES") continue;
        const v = g.node(e.from);
        if (v.type !== "EnvVar") continue;
        const list = out.get(e.to);
        if (list) list.push(v);
        else out.set(e.to, [v]);
    }
    return out;
}

/** Offsets -> Loc for one file's text (1-based lines, 0-based columns, UTF-16 offsets as in the parser). */
export function locator(text: string): (start: number, end: number) => Loc {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    const pos = (o: number) => {
        let lo = 0;
        let hi = starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (starts[mid] <= o) lo = mid;
            else hi = mid - 1;
        }
        return [lo + 1, o - starts[lo]] as const;
    };
    return (start, end) => {
        const [line, col] = pos(start);
        const [endLine, endCol] = pos(end);
        return { startOffset: start, endOffset: end, line, col, endLine, endCol };
    };
}
