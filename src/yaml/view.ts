// Read access to YAML AST nodes through the generic graph (SON / HAS_KEY / HAS_VALUE / REFERS_TO), so semantic
// passes depend on the graph, not on the parser's objects. Aliases are followed to their anchored node.
import type { Graph } from "../graph.js";

export type Entry = { key: string | null; pair: string; keyNode: string | null; value: string | null };

export class YamlView {
    constructor(readonly g: Graph) {}

    /** The node an alias refers to (through any chain of aliases), or the node itself. Null for an unresolved alias. */
    deref(id: string | null): string | null {
        for (let i = 0; id && this.g.node(id).type === "Alias"; i++) {
            if (i > 64) return null;
            const [e] = this.g.out(id, "REFERS_TO");
            id = e && this.g.node(e.to).type !== "UnresolvedReference" ? e.to : null;
        }
        return id;
    }

    type = (id: string | null) => (id ? this.g.node(id).type : null);
    isMap = (id: string | null): id is string => this.type(id) === "YAMLMap";
    isSeq = (id: string | null): id is string => this.type(id) === "YAMLSeq";
    isScalar = (id: string | null): id is string => this.type(id) === "Scalar";

    /** The root node of a Document. */
    root(docId: string): string | null {
        const [e] = this.g.out(docId, "SON");
        return e ? this.deref(e.to) : null;
    }

    /** A mapping's pairs in source order; values dereferenced. Duplicate keys are all returned. */
    entries(mapId: string | null): Entry[] {
        if (!this.isMap(mapId)) return [];
        return this.g.out(mapId, "SON").map((e) => {
            const [k] = this.g.out(e.to, "HAS_KEY");
            const [v] = this.g.out(e.to, "HAS_VALUE");
            const keyNode = k ? this.deref(k.to) : null;
            return { key: this.str(keyNode), pair: e.to, keyNode, value: v ? this.deref(v.to) : null };
        });
    }

    /** The value of the last pair with this key (YAML loaders keep the last duplicate). */
    get(mapId: string | null, key: string): Entry | undefined {
        return this.entries(mapId).findLast((e) => e.key === key);
    }

    items(seqId: string | null): string[] {
        if (!this.isSeq(seqId)) return [];
        return this.g
            .out(seqId, "SON")
            .map((e) => this.deref(e.to))
            .filter((x): x is string => !!x);
    }

    /** A scalar's value as a string (null for a non-scalar or a null scalar). */
    str(id: string | null): string | null {
        return this.isScalar(id) ? this.g.node(id).value : null;
    }
}
