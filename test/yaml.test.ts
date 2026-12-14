import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIXTURES, single } from "./helpers.js";

const structure = readFileSync(`${FIXTURES}yaml/structure.yml`, "utf8");

describe("YAML frontend", () => {
    const { graph: g, h } = single(structure, "structure.yml");
    const pair = (name: string) => h.one("Pair", { name });
    const valueOf = (name: string) => h.out(pair(name).id, "HAS_VALUE")[0];

    it("keeps nested mappings and sequences with order and style", () => {
        const nested = valueOf("nested");
        expect(nested.type).toBe("YAMLSeq");
        const items = g.out(nested.id, "SON");
        expect(items.map((e) => [e.key, e.idx])).toEqual([
            ["items", 0],
            ["items", 1],
        ]);
        const flow = g.node(items[1].to);
        expect(flow.type).toBe("YAMLMap");
        expect(h.props(flow).flow).toBe(true);
        expect(h.code(flow)).toBe("{ b: 1, c: [x, y] }");
        const c = valueOf("c");
        expect(h.out(c.id, "SON").map((n) => n.value)).toEqual(["x", "y"]);
        expect(h.props(valueOf("b"))).toMatchObject({ valueType: "number", raw: "1" });
    });

    it("keeps multiline scalars with raw source and parsed value", () => {
        const lit = valueOf("literal");
        expect(lit.value).toBe("line one\nline two\n");
        expect(h.props(lit)).toMatchObject({ scalarType: "BLOCK_LITERAL", raw: "|\n  line one\n  line two\n" });
        const folded = valueOf("folded");
        expect(folded.value).toBe("folded text");
        expect(h.props(folded).scalarType).toBe("BLOCK_FOLDED");
        const q = valueOf("quoted");
        expect(q.value).toBe('q"uote');
        expect(h.props(q).raw).toBe('"q\\"uote"');
    });

    it("links aliases to their anchors and keeps tags and empty values", () => {
        const base = valueOf("base");
        expect(h.props(base).anchor).toBe("base");
        const alias = valueOf("ref");
        expect(alias).toMatchObject({ type: "Alias", name: "base" });
        expect(h.out(alias.id, "REFERS_TO")).toEqual([base]);
        const tagged = valueOf("tagged");
        expect(tagged.value).toBe("42");
        expect(h.props(tagged)).toMatchObject({ tag: "tag:yaml.org,2002:str", valueType: "string" });
        const empty = valueOf("empty");
        expect(empty).toMatchObject({ type: "Scalar", value: null, startOffset: empty.endOffset });
    });

    it("gives every AST node except Document exactly one SON parent, with (parent, key, idx) unique", () => {
        const parents = new Map<string, number>();
        const slots = new Set<string>();
        for (const e of g.edges.filter((e) => e.rel === "SON")) {
            parents.set(e.to, (parents.get(e.to) ?? 0) + 1);
            const slot = `${e.from}|${e.key}|${e.idx}`;
            expect(slots.has(slot)).toBe(false);
            slots.add(slot);
        }
        for (const n of g.nodes.values()) {
            if (n.layer !== "ast") continue;
            expect(parents.get(n.id) ?? 0).toBe(n.type === "Document" ? 0 : 1);
        }
        // HAS_KEY / HAS_VALUE agree with the pair's SON children.
        for (const p of h.all("Pair")) {
            const son = Object.fromEntries(g.out(p.id, "SON").map((e) => [e.key, e.to]));
            expect(g.out(p.id, "HAS_KEY")[0]?.to).toBe(son.key);
            expect(g.out(p.id, "HAS_VALUE")[0]?.to).toBe(son.value);
        }
    });

    it("records accurate source locations", () => {
        for (const n of g.nodes.values()) {
            if (n.layer !== "ast" || n.type === "Document") continue;
            const lines = structure.split("\n");
            // line/col point at startOffset
            const before = structure.slice(0, n.startOffset!).split("\n");
            expect([n.line, n.col]).toEqual([before.length, before.at(-1)!.length]);
            if (n.type === "Scalar") expect(h.code(n)).toBe(h.props(n).raw ?? "");
            expect(n.line! <= lines.length).toBe(true);
        }
        const k = h.one("Scalar", { value: "nested" });
        expect([k.line, k.col, k.endLine, k.endCol]).toEqual([2, 2, 2, 8]);
        expect(h.code(pair("k"))).toBe("k: v");
    });

    it("splits multi-document files and keeps document boundaries", () => {
        const { graph, h: m } = single("a: 1\n---\n- x\n- y\n...\n---\nz\n", "multi.yml");
        const file = m.one("File");
        const docs = graph.out(file.id, "CONTAINS").filter((e) => graph.node(e.to).type === "Document");
        expect(docs.map((e) => e.idx)).toEqual([0, 1, 2]);
        expect(docs.map((e) => m.out(e.to, "SON")[0].type)).toEqual(["YAMLMap", "YAMLSeq", "Scalar"]);
        expect(docs.map((e) => m.props(graph.node(e.to)).index)).toEqual([0, 1, 2]);
    });

    it("reports duplicate keys and keeps both pairs", () => {
        const { h: d } = single("a: 1\na: 2\n", "dup.yml");
        expect(d.all("Pair", { name: "a" })).toHaveLength(2);
        const diag = d.one("Diagnostic", { name: "DUPLICATE_KEY" });
        expect(diag).toMatchObject({ language: "yaml", line: 2, col: 0 });
        expect(d.props(diag)).toMatchObject({ severity: "error", document: 0 });
    });

    it("reports malformed YAML without throwing and keeps what parsed", () => {
        const { h: d } = single("key: [unclosed\nother: : value\n", "bad.yml");
        const codes = d.all("Diagnostic").map((n) => n.name);
        expect(codes.length).toBeGreaterThan(0);
        expect(d.all("Diagnostic").every((n) => d.props(n).severity === "error")).toBe(true);
        expect(d.all("Document")).toHaveLength(1);
    });

    it("represents an alias without an anchor as an unresolved reference", () => {
        const { graph, h: d } = single("a: *nope\n", "alias.yml");
        const alias = d.one("Alias");
        const [t] = d.out(alias.id, "REFERS_TO");
        expect(t).toMatchObject({ type: "UnresolvedReference", layer: "reference", name: "nope" });
        expect(d.one("Diagnostic").name).toBe("UNRESOLVED_ALIAS");
        expect(graph.dangling()).toEqual([]);
    });

    it("handles empty and comment-only files", () => {
        expect(single("", "e.yml").h.all("Document")).toHaveLength(0);
        expect(single("# only\n", "c.yml").h.all("Document")).toHaveLength(0);
    });
});
