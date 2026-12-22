// The graph database: each Cypher text compiles once per connection, compiled statements hold no buffer memory between
// runs, and they die with their connection, also across many in-memory databases in one process (F30).
import lbug from "@ladybugdb/core";
import { afterEach, describe, expect, it, vi } from "vitest";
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
});
