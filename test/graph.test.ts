import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportGraph, inspect, stats, toDot } from "../src/commands.js";
import { buildGraph } from "../src/generate.js";
import { Graph } from "../src/graph.js";
import { RELATIONS } from "../src/schema.js";
import { GraphDb } from "../src/store.js";
import { FIXTURES, repo } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "espyal-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("graph integrity", () => {
    const { graph: g, sources, h } = repo();

    it("ingests every YAML file into one repository graph with explicit ownership", () => {
        const files = h.out(h.one("Repository").id, "CONTAINS");
        expect(files.map((f) => f.name)).toEqual([
            ".github/actions/setup/action.yml",
            ".github/workflows/anchors.yml",
            ".github/workflows/broken.yml",
            ".github/workflows/ci.yml",
            ".github/workflows/reusable.yml",
            "config/malformed.yml",
            "config/multi.yaml",
        ]);
        // Every Document belongs to exactly one File, and every AST node is reachable from its File's documents.
        for (const d of h.all("Document")) expect(h.into(d.id, "CONTAINS").map((f) => f.file)).toEqual([d.file]);
        const reached = new Set<string>();
        const stack = h.all("Document").map((d) => d.id);
        while (stack.length) {
            const id = stack.pop()!;
            reached.add(id);
            for (const e of g.out(id, "SON")) {
                expect(g.node(e.to).file).toBe(g.node(id).file);
                stack.push(e.to);
            }
        }
        for (const n of g.nodes.values()) if (n.layer === "ast") expect(reached.has(n.id)).toBe(true);
    });

    it("has no dangling relationships and only known relationship types", () => {
        expect(g.dangling()).toEqual([]);
        for (const e of g.edges) expect(RELATIONS).toContain(e.rel);
    });

    it("keeps node identities unique across files with identical content", () => {
        const text = "on: push\njobs:\n  a:\n    steps:\n      - run: x\n";
        const two = buildGraph(
            [
                { path: ".github/workflows/a.yml", text },
                { path: ".github/workflows/b.yml", text },
            ],
            "r"
        );
        const types = [...two.graph.nodes.values()].filter((n) => n.layer !== "repository");
        const a = types.filter((n) => n.file === ".github/workflows/a.yml");
        const b = types.filter((n) => n.file === ".github/workflows/b.yml");
        expect(a.length).toBe(b.length);
        expect(a.some((n) => b.some((m) => m.id === n.id))).toBe(false);
    });

    it("generates identical ids and relationships on every run", () => {
        const again = repo().graph;
        expect([...again.nodes.keys()].sort()).toEqual([...g.nodes.keys()].sort());
        expect(again.edges).toEqual(g.edges);
        // Independent of the order the files are given in.
        const reversed = buildGraph([...sources].reverse(), "repo").graph;
        expect(
            [...reversed.nodes.values()]
                .filter((n) => n.type !== "Repository")
                .map((n) => n.id)
                .sort()
        ).toEqual(
            [...g.nodes.values()]
                .filter((n) => n.type !== "Repository")
                .map((n) => n.id)
                .sort()
        );
    });
});

describe("database", () => {
    const dbPath = join(dir, "repo.db");
    let db: GraphDb;
    const { graph: g, sources, summary } = repo();
    beforeAll(async () => {
        await GraphDb.write(dbPath, g, sources, { durationMs: Math.round(summary.durationMs) });
        db = await GraphDb.open(dbPath);
    });
    afterAll(() => db?.close());

    it("stores every node and relationship", async () => {
        const s = await stats(db, dbPath);
        expect(s.nodes).toBe(g.nodes.size);
        expect(Object.values(s.relationships).reduce((a, b) => a + b, 0)).toBe(g.edges.length);
        expect(s.files).toBe(7);
        expect(s.documents).toBe(8);
        expect(s.references.CALLS_ACTION).toEqual({ resolved: 2, external: 5, unresolved: 1 });
        expect(s.references.CALLS_WORKFLOW).toEqual({ resolved: 1, external: 1, unresolved: 0 });
        expect(s.references.DEPENDS_ON).toEqual({ resolved: 3, external: 0, unresolved: 1 });
        expect(s.references.REFERS_TO).toEqual({ resolved: 1, external: 0, unresolved: 0 });
        expect(s.expressions).toMatchObject({
            expressions: [...g.nodes.values()].filter((n) => n.type === "Expression").length,
            references: 8,
            byResolution: { exact: 5, runtime: 3 },
            bindings: { inputs: 2, outputs: 3, sites: 3 },
        });
        expect(s.diagnostics.map((d) => d.code)).toContain("DUPLICATE_KEY");
        expect(s.databaseBytes).toBeGreaterThan(0);
        expect(s.generationMs).not.toBeNull();
    });

    it("round-trips rows unchanged", async () => {
        const exported = await exportGraph(db);
        const byId = new Map(exported.nodes.map((n) => [n.id as string, n]));
        for (const n of g.nodes.values())
            expect(byId.get(n.id)).toEqual({ ...n, props: n.props ? JSON.parse(n.props) : null });
        expect(exported.edges).toHaveLength(g.edges.length);
    });

    it("refuses to overwrite without force", async () => {
        await expect(GraphDb.write(dbPath, g, sources, {})).rejects.toThrow(/refusing to overwrite/);
    });

    it("inspects a node with its relationships and source", async () => {
        const job = [...g.nodes.values()].find((n) => n.type === "Job" && n.name === "test")!;
        const r = (await inspect(db, job.id))!;
        expect(r.node).toMatchObject({ id: job.id, type: "Job", language: "github-actions" });
        expect(r.source!.startsWith("test:")).toBe(true);
        expect(r.outgoing.map((e) => e.rel)).toEqual(
            expect.arrayContaining(["DEPENDS_ON", "HAS_STEP", "HAS_CONDITION", "DERIVED_FROM"])
        );
        expect(r.incoming.map((e) => e.rel)).toEqual(expect.arrayContaining(["HAS_JOB", "SCOPES"]));
        expect(await inspect(db, "nope")).toBeNull();
        const top = (await inspect(db)) as { files: unknown[] };
        expect(top.files).toHaveLength(7);
    });

    it("exports parallel edges that differ only in props in one order, whatever order they were inserted in", async () => {
        const exported = async (order: number[]) => {
            const t = new Graph();
            for (const id of ["a", "b"])
                t.addNode({ id, layer: "semantic", language: null, type: "Variable", file: null });
            for (const i of order) t.addEdge("FLOWS_TO", "a", "b", { props: { kind: "value", via: `v${i}` } });
            const tdb = await GraphDb.memory(t, [], {});
            try {
                return JSON.stringify(await exportGraph(tdb));
            } finally {
                tdb.close();
            }
        };
        expect(await exported([2, 1])).toBe(await exported([1, 2]));
    });

    it("exports DOT", async () => {
        const dot = toDot(await exportGraph(db));
        expect(dot.startsWith("digraph espyal {")).toBe(true);
        expect(dot).toContain('[label="HAS_JOB"]');
    });
});

describe("CLI", () => {
    const cli = (...args: string[]) => execFileSync("npx", ["tsx", "src/cli.ts", ...args], { encoding: "utf8" });
    it("generates, then exports byte-identical JSON across runs", () => {
        const a = join(dir, "a.db");
        const b = join(dir, "b.db");
        expect(cli("graph", "generate", `${FIXTURES}repo`, "-o", a)).toMatch(/7 file\(s\), 8 document\(s\)/);
        cli("graph", "generate", `${FIXTURES}repo`, "-o", b);
        const ja = cli("graph", "export", a, "--format", "json");
        expect(cli("graph", "export", b, "--format", "json")).toBe(ja);
        expect(JSON.parse(ja).nodes.length).toBeGreaterThan(100);
        expect(cli("graph", "stats", a)).toMatch(/references \(resolved \/ external \/ unresolved\)/);
        expect(cli("graph", "export", a, "--format", "dot")).toMatch(/^digraph/);
    });
});
