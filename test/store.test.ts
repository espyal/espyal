// The graph database: each Cypher text compiles once per connection, compiled statements hold no buffer memory between
// runs, and they die with their connection, also across many in-memory databases in one process (F30).
import lbug from "@ladybugdb/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Graph, NO_LOC } from "../src/graph.js";
import { GraphDb } from "../src/store.js";
import { single } from "./helpers.js";

const { graph, sources } = single("on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo a\n");
const BY_ID = "MATCH (n:Node) WHERE n.id IN $ids RETURN n.id AS id ORDER BY id";
const ALL = "MATCH (n:Node) RETURN count(*) AS n";

afterEach(() => vi.restoreAllMocks());

describe("GraphDb", () => {
    it("compiles each text once: the check, then every run with and without parameters", async () => {
        const db = await GraphDb.memory(graph, sources, {});
        const prepare = vi.spyOn(lbug.Connection.prototype, "prepare");
        try {
            const ids = [...graph.nodes.keys()].sort().slice(0, 2);
            expect(await db.check(BY_ID)).toBeNull();
            for (let i = 0; i < 3; i++) expect((await db.query(BY_ID, { ids })).map((r) => r.id)).toEqual(ids);
            for (let i = 0; i < 3; i++) expect(Number((await db.query(ALL))[0].n)).toBe(graph.nodes.size);
            expect(prepare.mock.calls.map(([q]) => q)).toEqual([BY_ID, ALL]);
        } finally {
            await db.close();
        }
    });

    it("keeps no buffer memory in compiled statements (the default scope keeps each one's last run)", async () => {
        const db = await GraphDb.memory(graph, sources, {});
        try {
            const [row] = await db.query("CALL current_setting('enable_cached_prepared_statement') RETURN *");
            expect(Object.values(row)).toEqual(["NONE"]);
        } finally {
            await db.close();
        }
    });

    it("runs cached statements across well over 100 databases in one process, never after close", async () => {
        const ids = [...graph.nodes.keys()].sort().slice(0, 1);
        for (let i = 0; i < 150; i++) {
            const db = await GraphDb.memory(graph, sources, {});
            expect(await db.check(BY_ID)).toBeNull();
            for (let k = 0; k < 3; k++) expect((await db.query(BY_ID, { ids })).map((r) => r.id)).toEqual(ids);
            await db.close();
            if (i === 149) await expect(db.query(BY_ID, { ids })).rejects.toThrow(/closed/);
        }
    }, 600_000);

    it("loads every row whatever its values: a number that is none becomes null", async () => {
        const g = new Graph();
        const node = (id: string, startOffset: number, name: string | null) =>
            g.addNode({
                ...{ id, layer: "ast", language: "yaml", type: "Scalar", file: "a.yml", name },
                loc: { ...NO_LOC, startOffset, endOffset: 3 },
            });
        node("a", 1, null);
        node("b", NaN, "12");
        node("c", 1.5, "");
        g.addEdge("SON", "a", "b", { idx: 0 });
        g.addEdge("SON", "a", "c", { key: "k", props: { x: 1 } });
        const db = await GraphDb.memory(g, [], { files: 1 });
        try {
            const n = await db.query(
                "MATCH (n:Node) RETURN n.id AS id, n.startOffset AS s, n.name AS name ORDER BY id"
            );
            expect(n.map((r) => [r.id, r.s === null ? null : Number(r.s), r.name])).toEqual([
                ["a", 1, null],
                ["b", null, "12"],
                ["c", null, ""],
            ]);
            const e = await db.query(
                "MATCH (:Node)-[r:SON]->(n:Node) RETURN n.id AS id, r.key AS key, r.idx AS idx, r.props AS props ORDER BY id"
            );
            expect(e.map((r) => [r.id, r.key, r.idx === null ? null : Number(r.idx), r.props])).toEqual([
                ["b", null, 0, null],
                ["c", "k", null, '{"x":1}'],
            ]);
        } finally {
            await db.close();
        }
    });
});
