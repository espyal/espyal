// Rule execution over a graph: graph and flow rules, barriers, interceptors, exclusions, certainty, summaries,
// bounds, chaining, context, confidence, and the output formats. Synthetic rules: they test the interface only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FlowGraph } from "../src/flow.js";
import { generate } from "../src/generate.js";
import type { EsqFinding, EsqResult, EsqRule, UncertaintyKind } from "../src/query/api.js";
import { formatText, toJson, toSarif } from "../src/query/format.js";
import { loadQueryPack } from "../src/query/load.js";
import { checkCypher, confidence, openRepository, runRules, type QueryTarget } from "../src/query/run.js";
import { GraphDb } from "../src/store.js";
import { FIXTURES } from "./helpers.js";

const REPO = `${FIXTURES}query-repos/flow`;
let rules: EsqRule[];
let target: QueryTarget & { db: GraphDb };
let result: EsqResult;
const of = (id: string) => result.findings.filter((f) => f.ruleId === id);
const lines = (fs: EsqFinding[]) => fs.map((f) => f.location.startLine);
const at = (id: string, line: number) => of(id).find((f) => f.location.startLine === line)!;

beforeAll(async () => {
    rules = (await loadQueryPack(`${FIXTURES}query-packs/basic`)).rules;
    target = await openRepository(REPO);
    result = await runRules(target, rules, { pack: { name: "basic-pack", version: "1.2.3" } });
});
afterAll(() => target.db.close());

describe("running rules", () => {
    it("compiles every query against the database", async () => {
        expect(await checkCypher(target.db, rules)).toEqual([]);
        const bad = {
            ...rules.find((r) => r.id === "test/trigger")!,
            match: { cypher: "MATCH (n:Nope) RETURN n.id AS id" },
        };
        expect((await checkCypher(target.db, [bad as EsqRule]))[0]).toMatch(/^test\/trigger: selector 0: .*Nope/);
        expect(result.errors).toEqual([]);
    });

    it("context of a location in a local action: the triggers of every workflow that calls it (any-caller)", async () => {
        const inAction = {
            ...rules.find((r) => r.id === "test/trigger")!,
            id: "test/in-action",
            match: {
                cypher: "MATCH (n:Node {type: 'Step'}) WHERE n.file ENDS WITH 'greet/action.yml' RETURN n.id AS id",
            },
        } as EsqRule;
        const [f] = (await runRules(target, [inAction])).findings;
        expect(f.context).toMatchObject({ entry: "any-caller", triggers: ["push", "workflow_dispatch"] });
        expect(f).toMatchObject({ confidence: "medium", status: "possible" });
        expect(f.context.workflow).toBeUndefined();
    });

    it("anchor: a sink row's `anchor` is the primary location, the flow's end a related location", async () => {
        const anchored = {
            ...rules.find((r) => r.id === "test/definite")!,
            id: "test/anchored",
            sinks: {
                cypher: `MATCH (i:Node {type: 'Interpolation'}), (e:Node {type: 'Expression'}) WHERE i.language = 'bash' AND i.props CONTAINS concat('"expression":"', e.id, '"') RETURN i.id AS id, e.id AS anchor`,
            },
        } as EsqRule;
        const [f] = (await runRules(target, [anchored])).findings;
        expect(f.location).toMatchObject({ type: "Expression", startLine: 8 });
        expect(f.related.at(-1)).toMatchObject({ type: "Interpolation", role: "step", startLine: 8 });
        expect(f.evidence.path!.nodes.at(-1)!.type).toBe("Interpolation");
    });

    it("graph rules: evidence ids are sorted and distinct, whatever order the query returns them in", async () => {
        const graph = rules.find((r) => r.id === "test/trigger")!;
        const listed = (order: string) =>
            ({
                ...graph,
                match: {
                    cypher: `MATCH (w:Node {type: 'Workflow'})-[:HAS_TRIGGER]->(t:Node {type: 'Trigger'}) WITH w, collect(t.id) AS ts RETURN w.id AS id, ${order} AS evidence`,
                },
            }) as EsqRule;
        const ev = async (order: string) =>
            (await runRules(target, [listed(order)])).findings.map((f) => f.evidence.nodes!.map((n) => n.id));
        const sorted = await ev("list_sort(ts)");
        expect(sorted.some((e) => e.length > 1)).toBe(true);
        expect(await ev("list_reverse(list_sort(ts)) + ts")).toEqual(sorted);
    });

    it("graph rules: every row a finding, with evidence nodes, `uses` binding and the workflow's context", () => {
        const fs = of("test/trigger");
        expect(fs.map((f) => f.location.name)).toEqual(["issues", "issue_comment"]);
        expect(fs[0].evidence).toMatchObject({ kind: "trigger", certainty: "definite", nodes: [{ type: "Workflow" }] });
        expect(fs[0].related).toMatchObject([{ role: "evidence", type: "Workflow", name: "triage" }]);
        expect(fs[0].context).toMatchObject({ workflow: { name: "triage" }, triggers: ["issue_comment", "issues"] });
        expect(fs[0]).toMatchObject({ confidence: "high", status: "confirmed", ruleKind: "graph" });
    });

    it("flow rules: one finding per (source, sink), located at the sink, with path, context and landing", () => {
        const f = at("test/flow", 8);
        expect(f.location).toMatchObject({ type: "Interpolation", file: ".github/workflows/ci.yml", startCol: 20 });
        expect(f.source).toMatchObject({ type: "ContextProperty", name: "github.event.issue.title", file: null });
        // each intermediate path node once, as a step; the source once (no duplicates)
        expect(f.related.map((x) => x.role)).toEqual(["source", "step", "step"]);
        expect(f.evidence.path!.nodes.map((n) => n.type)).toEqual([
            "ContextProperty",
            "IndexAccess",
            "Expression",
            "Interpolation",
        ]);
        expect(f.evidence.path!.edges.length).toBe(3);
        expect(f.evidence.landing!.kind).toBe("command-text");
        expect(f.context).toMatchObject({ job: { name: "greet" }, step: { name: "direct" }, callString: [] });
        expect(f).toMatchObject({ confidence: "high", status: "confirmed", provenance: { kind: "native" } });
        expect(f.explanation).toBe("A test invariant.");
    });

    it("barriers cut the traversal: a flow only through one is a suppressed finding with the barrier's reason", () => {
        expect(at("test/flow", 10).suppression).toEqual({
            by: "barrier",
            reason: "test barrier: the expression on line 10",
        });
        expect(at("test/definite", 10).suppression).toBeUndefined(); // the same flow, no barrier
    });

    it("interceptors: a barrier row suppresses, a guard row lowers confidence", () => {
        const f = at("test/flow", 13);
        expect(f.suppression).toEqual({ by: "interceptor", reason: "test barrier: single quotes" });
        expect(f.annotations.map((a) => `${a.kind}: ${a.text}${a.barrier ? " [barrier]" : ""}`)).toEqual([
            "guard: github.event.issue.title != ''",
            "quoting: single-quoted [barrier]",
        ]);
        expect(f.uncertainty.map((u) => u.kind)).toEqual(["guard"]);
        expect(f).toMatchObject({ confidence: "medium", status: "confirmed" });
    });

    it("interceptors: rows of kinds other than guard annotate without lowering confidence", async () => {
        const info = {
            ...rules.find((r) => r.id === "test/definite")!,
            id: "test/info",
            interceptors: ["MATCH (n:Node {id: $sink}) RETURN n.id AS id, 'quoting' AS kind, 'explained' AS text"],
        } as EsqRule;
        const f = (await runRules(target, [info])).findings.find((x) => x.location.startLine === 8)!;
        expect(f.annotations.map((a) => a.kind)).toEqual(["quoting"]);
        expect(f).toMatchObject({ uncertainty: [], confidence: "high", status: "confirmed" });
    });

    it("exclusions drop findings", () => {
        expect(lines(of("test/excluded"))).toEqual([8]);
    });

    it("accept: weaker paths are not reported", () => {
        expect(lines(of("test/flow"))).toEqual([8, 10, 13, 15, 22]);
        expect(lines(of("test/definite"))).toEqual([8, 10, 13, 22]);
        expect(at("test/flow", 15)).toMatchObject({
            confidence: "low",
            status: "possible",
            evidence: { certainty: "possible" },
        });
    });

    it("summaries: summary edges give summary provenance, and can be turned off", () => {
        const f = at("test/flow", 22);
        expect(f.provenance.kind).toBe("summary");
        expect(f.provenance.models).toMatchObject([{ action: "actions/download-artifact", version: "v8.0.2" }]);
        expect(f).toMatchObject({ confidence: "high", status: "confirmed" }); // a summary of a pinned version
        expect(lines(of("test/no-summaries"))).toEqual([8, 10, 13, 15]);
    });

    it("bounds are recorded as truncated unknowns, never dropped silently", () => {
        expect(of("test/bounded")).toEqual([]);
        const bounded = result.unknowns.filter((u) => u.ruleId === "test/bounded");
        expect(bounded.length).toBeGreaterThan(0);
        expect(bounded.every((u) => u.reason === "truncated" && /depth bound 2 reached/.test(u.boundary.detail))).toBe(
            true
        );
        expect(of("test/capped").length).toBe(1);
        expect(result.unknowns.filter((u) => u.ruleId === "test/capped").map((u) => u.boundary.detail)).toEqual([
            "finding bound 1 reached",
        ]);
    });

    it("unknowns: listed end kinds are opaque flows, not findings", () => {
        const u = result.unknowns.filter((x) => x.ruleId === "test/opaque");
        expect(u.length).toBe(5);
        expect(u.every((x) => x.reason === "opaque" && x.boundary.kind === "log" && x.end!.name === "stdout")).toBe(
            true
        );
        expect(lines(of("test/opaque"))).toEqual([8, 10, 13, 15, 22]);
    });

    it("zero-hop: a source that is a sink is a finding with a 0-edge path", () => {
        const fs = of("test/zero-hop");
        expect(fs.length).toBe(6);
        expect(fs.every((f) => f.evidence.path!.edges.length === 0 && f.source!.node === f.location.node)).toBe(true);
    });

    it("chaining: `after` rules run first and bind $flagged to their unsuppressed findings' locations", async () => {
        expect(lines(of("test/chained"))).toEqual([8, 15, 22]);
        const only = await runRules(
            target,
            rules.filter((r) => ["test/flow", "test/chained"].includes(r.id)),
            {
                report: ["test/chained"],
            }
        );
        expect(only.rules.map((r) => r.id)).toEqual(["test/chained"]);
        expect([...new Set(only.findings.map((f) => f.ruleId))]).toEqual(["test/chained"]);
        const alone = await runRules(
            target,
            rules.filter((r) => r.id === "test/chained")
        );
        expect(alone.errors).toEqual([{ ruleId: "test/chained", message: "'after' rule(s) test/flow did not run" }]);
    });

    it("context of a definition analysed for any caller: the callers' workflows' triggers", () => {
        const [f] = of("test/in-action");
        expect(f.context).toMatchObject({ entry: "any-caller", triggers: ["push", "workflow_dispatch"] });
        expect(f).toMatchObject({ confidence: "medium", status: "possible" });
        expect(f.context.workflow).toBeUndefined();
    });

    it("deduplicates by rule, primary location and source, and keeps distinct instances", async () => {
        const ids = result.findings.map((f) => f.id);
        expect(new Set(ids).size).toBe(ids.length);
        const flow = rules.find((r) => r.id === "test/flow")! as Extract<EsqRule, { kind: "flow" }>;
        // The same sinks twice, by another query text: one finding per sink, not two.
        const twice = {
            ...flow,
            id: "x/twice",
            sinks: [
                flow.sinks,
                { cypher: "MATCH (n:Node {type: 'Interpolation'}) WHERE n.language = 'bash' RETURN n.id AS id" },
            ],
        } as EsqRule;
        const r = await runRules(target, [twice]);
        expect(lines(r.findings)).toEqual([8, 10, 13, 15, 22]);
    });

    it("reports a rule that fails at run time and keeps the others", async () => {
        const bad = {
            ...rules.find((r) => r.id === "test/trigger")!,
            id: "x/bad",
            match: { cypher: "RETURN 'nope' AS id" },
        };
        const r = await runRules(target, [bad as EsqRule, rules.find((x) => x.id === "test/trigger")!]);
        expect(r.errors).toEqual([{ ruleId: "x/bad", message: "no node nope" }]);
        expect(r.findings.length).toBe(2);
    });
});

describe("confidence table", () => {
    it("takes the lowest cap that applies, lowers one level per guard, and is possible only on incomplete analysis", () => {
        const c = (...k: UncertaintyKind[]) => confidence(k.map((kind) => ({ kind })));
        expect(c()).toEqual({ confidence: "high", status: "confirmed" });
        for (const k of ["conditional", "summary"] as const)
            expect(c(k)).toEqual({ confidence: "high", status: "confirmed" });
        for (const k of ["major-line", "unknown-caller", "assumed-checkout", "any-caller"] as const)
            expect(c("summary", k)).toEqual({ confidence: "medium", status: "possible" });
        for (const k of ["possible", "truncated"] as const)
            expect(c("conditional", k)).toEqual({ confidence: "low", status: "possible" });
        expect(c("guard")).toEqual({ confidence: "medium", status: "confirmed" });
        expect(c("guard", "major-line")).toEqual({ confidence: "low", status: "possible" });
        expect(c("guard", "guard", "guard")).toEqual({ confidence: "low", status: "confirmed" });
    });
});

describe("output", () => {
    it("is deterministic, from memory or from a database written to disk and opened read-only", async () => {
        const again = await runRules(target, rules, { pack: { name: "basic-pack", version: "1.2.3" } });
        expect(toJson(again)).toBe(toJson(result));
        const dir = mkdtempSync(join(tmpdir(), "esq-db-"));
        try {
            const { sources, graph } = generate(REPO);
            await GraphDb.write(join(dir, "g.db"), graph, sources, {});
            const db = await GraphDb.open(join(dir, "g.db"));
            try {
                const fromDb = await runRules(db, rules, { pack: { name: "basic-pack", version: "1.2.3" } });
                expect(toJson(fromDb)).toBe(toJson(result));
                const fromBoth = await runRules({ db, flow: FlowGraph.fromGraph(graph) }, rules, {
                    pack: { name: "basic-pack", version: "1.2.3" },
                });
                expect(toJson(fromBoth)).toBe(toJson(result));
            } finally {
                await db.close();
            }
        } finally {
            rmSync(dir, { recursive: true });
        }
        expect(JSON.stringify(result)).not.toMatch(/"(rank|security-severity|score)"/);
    });

    it("SARIF 2.1.0: driver and pack extension, located results, code flows, suppressions, notifications", () => {
        const s = toSarif(result);
        expect(s.version).toBe("2.1.0");
        expect(s.runs.length).toBe(1);
        const run = s.runs[0];
        expect(run.tool.driver.name).toBe("espyal");
        const ext = run.tool.extensions[0];
        expect(ext).toMatchObject({ name: "basic-pack", version: "1.2.3" });
        expect(ext.rules.map((r) => r.id)).toEqual(result.rules.map((r) => r.id));
        const flowRule = ext.rules.find((r) => r.id === "test/flow")!;
        expect(flowRule).toMatchObject({
            defaultConfiguration: { level: "warning" },
            helpUri: "https://example.invalid/test",
            properties: { tags: ["test", "external/cwe/cwe-78"], severity: "medium" },
        });
        expect(run.results.length).toBe(result.findings.length);
        for (const [i, r] of run.results.entries()) {
            const f = result.findings[i];
            expect(ext.rules[r.rule.index].id).toBe(r.ruleId);
            expect(r.rule.toolComponent).toEqual({ index: 0 });
            expect(["note", "warning", "error"]).toContain(r.level);
            expect(r.locations[0].physicalLocation!.artifactLocation.uri).toBe(f.location.file);
            expect(r.locations[0].physicalLocation!.region).toMatchObject({ startLine: f.location.startLine });
            expect(r.partialFingerprints["espyal/v1"]).toBe(f.id);
            expect(!!r.suppressions).toBe(!!f.suppression);
            for (const rl of r.relatedLocations ?? []) expect(rl.physicalLocation).toBeDefined();
            if (f.evidence.path)
                expect(r.codeFlows![0].threadFlows[0].locations.length).toBe(f.evidence.path.nodes.length);
            expect(JSON.stringify(r)).not.toMatch(/"rank"|security-severity/);
        }
        const notes = run.invocations[0].toolExecutionNotifications;
        expect(notes.length).toBe(result.unknowns.length);
        expect(notes.some((n) => n.descriptor.id === "espyal.unknown-flow" && n.level === "note")).toBe(true);
        expect(notes.some((n) => n.descriptor.id === "espyal.truncated" && n.level === "warning")).toBe(true);
        expect(run.invocations[0].executionSuccessful).toBe(true);
    });

    it("text: a concise summary", () => {
        const t = formatText(result);
        expect(t.split("\n")[0]).toMatch(
            /query pack basic-pack@1\.2\.3, 11 rule\(s\): \d+ finding\(s\) \(\d+ suppressed\)/
        );
        expect(t).toMatch(
            /MEDIUM test\/flow \.github\/workflows\/ci\.yml:10:19 \[high confidence, confirmed\] suppressed: test barrier/
        );
        expect(t).toMatch(/in a definition .* on push, workflow_dispatch \(any-caller\)/);
        expect(t).toContain("  ? guard: github.event.issue.title != ''\n");
        expect(t).not.toContain("guard: guard:");
    });
});
