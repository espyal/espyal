// Which sinks a flow reaches: a flow continues through a sink. Synthetic rules over test/fixtures/query-repos/witness.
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
const ofCommand = (name: string) =>
    `MATCH (w:Node {id: $sink})<-[:SON]-(:Node)<-[:DERIVED_FROM]-(c:Node {type: 'ShellCommand'}) WHERE c.name = '${name}' RETURN c.id AS id`;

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

    it("an exclusion that drops the first sink keeps the later one", async () => {
        const res = await run(rule("t/not-show", { exclusions: [ofCommand("show")] }));
        expect(lines(res.findings)).toEqual([11, 21]);
        expect(res.findings[0].evidence.path!.nodes.map((n) => n.startLine)).toContain(12);
    });
});
