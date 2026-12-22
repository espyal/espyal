// Which sinks a flow reaches and which witness path an exclusion judges: a flow continues through a sink, and an
// exclusion that reads `$path` drops a finding only when it holds on every witness path. Synthetic rules over
// test/fixtures/query-repos/witness.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EsqFinding, EsqFlowRule } from "../src/query/api.js";
import { openRepository, runRules, type QueryTarget } from "../src/query/run.js";
import { GraphDb } from "../src/store.js";
import { FIXTURES } from "./helpers.js";

const meta = {
    kind: "flow",
    severity: "medium",
    message: "test message",
    description: "Synthetic rule exercising witness paths.",
    invariant: "A test invariant.",
    remediation: "Nothing to fix: a test.",
    references: ["https://example.invalid/test"],
} as const;
const rule = (id: string, extra: Partial<EsqFlowRule> = {}): EsqFlowRule => ({
    ...meta,
    id,
    name: id,
    sources: {
        cypher: "MATCH (n:Node {type: 'ContextProperty'}) WHERE n.name = 'github.event.issue.title' RETURN n.id AS id",
    },
    // Argument words of `show` (a shell function) and `printf`.
    sinks: {
        cypher: "MATCH (c:Node {type: 'ShellCommand'})-[:DERIVED_FROM]->(:Node)-[a:SON]->(w:Node {type: 'Word'}) WHERE a.key = 'args' AND c.name IN ['show', 'printf'] RETURN w.id AS id",
    },
    ...extra,
});
const onPath = (names: string[]) =>
    `MATCH (p:Node) WHERE p.id IN $path AND p.name IN [${names.map((n) => `'${n}'`).join(", ")}] RETURN p.id AS id`;
const ofCommand = (name: string) =>
    `MATCH (w:Node {id: $sink})<-[:SON]-(:Node)<-[:DERIVED_FROM]-(c:Node {type: 'ShellCommand'}) WHERE c.name = '${name}' RETURN c.id AS id`;
const pathNames = (f: EsqFinding) => f.evidence.path!.nodes.map((n) => n.name);

let target: QueryTarget & { db: GraphDb };
beforeAll(async () => {
    target = await openRepository(`${FIXTURES}query-repos/witness`);
});
afterAll(() => target.db.close());
const run = async (r: EsqFlowRule) => runRules(target, [r]);
const lines = (fs: EsqFinding[]) => fs.map((f) => f.location.startLine).sort((a, b) => a! - b!);

describe("sinks along one flow", () => {
    it("a flow continues through a sink: a sink further along is its own finding", async () => {
        // `show "$T"` (line 12) passes the value to `printf … $1` (line 11) inside the function.
        expect(lines((await run(rule("t/all"))).findings)).toEqual([11, 12, 21]);
    });

    it("a bound hit going on from a sink does not truncate the finding there", async () => {
        const res = await run(rule("t/bounded", { bounds: { maxDepth: 7 } }));
        const f = res.findings.find((x) => x.location.startLine === 12)!;
        expect(f.evidence.path!.edges).toHaveLength(7);
        expect(f.uncertainty.map((u) => u.kind)).not.toContain("truncated");
        expect(res.unknowns.some((u) => u.reason === "truncated" && u.end?.node === f.location.node)).toBe(true);
    });

    it("an exclusion that drops the first sink keeps the later one", async () => {
        const res = await run(rule("t/not-show", { exclusions: [ofCommand("show")] }));
        expect(lines(res.findings)).toEqual([11, 21]);
        expect(res.findings[0].evidence.path!.nodes.map((n) => n.startLine)).toContain(12);
    });
});

describe("exclusions judged on every witness path", () => {
    it("the shortest path is excluded, a longer one is not: the finding stays, with the longer path", async () => {
        const all = (await run(rule("t/all"))).findings.find((f) => f.location.startLine === 21)!;
        expect(pathNames(all)).toContain("near");
        const res = await run(rule("t/not-near", { exclusions: [onPath(["near"])] }));
        const f = res.findings.find((x) => x.location.startLine === 21)!;
        expect(pathNames(f)).toContain("farther");
        expect(pathNames(f)).not.toContain("near");
        expect(f.related.filter((r) => r.role === "step").map((r) => r.name)).toContain("farther");
    });

    it("an exclusion that holds on every path drops the finding", async () => {
        const res = await run(rule("t/neither", { exclusions: [onPath(["near", "farther"])] }));
        expect(lines(res.findings)).toEqual([11, 12]);
        expect(res.unknowns).toEqual([]);
    });

    it("an exclusion without $path is not retried on other paths", async () => {
        const res = await run(rule("t/not-printf", { exclusions: [ofCommand("printf"), onPath(["near"])] }));
        expect(lines(res.findings)).toEqual([12]);
    });

    it("a barrier still cuts every path: the excluded witness is not replaced by a barred one", async () => {
        const res = await run(
            rule("t/barred", {
                exclusions: [onPath(["near"])],
                barriers: [
                    {
                        cypher: "MATCH (n:Node {type: 'Assign'}) WHERE n.name = 'farther' RETURN n.id AS id",
                        reason: "test barrier",
                    },
                ],
            })
        );
        expect(lines(res.findings)).toEqual([11, 12]);
    });
});

describe("witness enumeration", () => {
    it("lists distinct paths to a node, shortest first, and says when the bound cut it", async () => {
        const fg = target.flow!;
        const [src] = [...fg.nodes.values()].filter(
            (n) => n.type === "ContextProperty" && n.name === "github.event.issue.title"
        );
        // `$pick`, the last word of line 21.
        const sink = [...fg.nodes.values()]
            .filter((n) => n.type === "Word" && n.line === 21)
            .sort((a, b) => b.col! - a.col!)[0];
        const res = fg.trace({ from: [src.id], to: [sink.id], witnesses: true });
        const all = res.witnesses!(sink.id, 10);
        expect(all.complete).toBe(true);
        expect(all.paths.length).toBe(2);
        expect(all.paths[0].nodes.map((n) => n.id)).toEqual(res.paths[0].nodes.map((n) => n.id));
        expect(all.paths[0].hops).toBeLessThanOrEqual(all.paths[1].hops);
        expect(all.paths[1].nodes.map((n) => n.name)).toContain("farther");
        const one = res.witnesses!(sink.id, 1);
        expect(one).toMatchObject({ complete: false, paths: [all.paths[0]] });
    });
});
