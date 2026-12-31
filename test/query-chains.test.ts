// Capability and consequence rules: how findings, capabilities and sinks are joined. Synthetic rules, interface only.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSettings } from "../src/github/settings.js";
import type { EsqRule } from "../src/query/api.js";
import { formatText, toJson, toSarif } from "../src/query/format.js";
import { selectRules } from "../src/query/load.js";
import { checkCypher, hideBlocked, openRepository, runRules, type QueryTarget } from "../src/query/run.js";
import { validateChains, validateRules } from "../src/query/validate.js";
import type { GraphDb } from "../src/store.js";

const base = { name: "n", message: "m", description: "d", invariant: "i", severity: "high", remediation: "r" };
const more = { ...base, references: ["https://example.com"], ruleset: ["default"] };
const command = (name: string) => `MATCH (n:Node {type: 'ShellCommand', name: '${name}'})`;
const step = (from: string, to: string, rest = "") =>
    `MATCH (a:Node), (b:Node {type: 'ShellCommand', name: '${to}'}) WHERE a.id IN $flagged AND a.name = '${from}' RETURN a.id AS from, b.id AS id, '${from} to ${to}' AS text${rest}`;
const sinks = {
    cypher: `${command("sink")} WITH n MATCH (j:Node {type: 'Job'}) WHERE j.file = n.file AND j.startOffset <= n.startOffset AND j.endOffset >= n.endOffset RETURN n.id AS id, j.id AS job`,
};
const RULES = [
    { ...more, id: "t/start", kind: "graph", match: { cypher: `${command("start")} RETURN n.id AS id` } },
    { ...more, id: "t/other", kind: "graph", match: { cypher: `${command("other")} RETURN n.id AS id` } },
    {
        ...more,
        id: "t/cap",
        kind: "capability",
        links: [
            { after: ["t/start"], cypher: step("start", "middle", ", 'conditional' AS state, [a.id] AS evidence") },
        ],
    },
    {
        ...more,
        id: "t/end",
        kind: "consequence",
        target: "thing",
        sinks,
        links: [
            { after: ["t/cap"], cypher: step("middle", "sink", ", 'maintainer' AS interaction") },
            { after: ["t/start"], cypher: step("start", "sink", ", 'unknown' AS state") },
            { after: ["t/other"], cypher: step("other", "sink", ", 'blocked' AS state") },
        ],
    },
] as unknown as EsqRule[];

let dir: string;
let target: QueryTarget & { db: GraphDb };
beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "espyal-chains-"));
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    const jobs = ["start", "middle", "sink", "other"]
        .map((c) => `  ${c}:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${c}\n`)
        .join("");
    writeFileSync(join(dir, ".github/workflows/a.yml"), `on: push\njobs:\n${jobs}`);
    target = await openRepository(dir);
});
afterAll(async () => {
    await target.db.close();
    rmSync(dir, { recursive: true });
});
const without = (id: string, change: object) => RULES.map((r) => (r.id === id ? ({ ...r, ...change } as EsqRule) : r));

describe("chains", () => {
    it("joins findings, capabilities and sinks: the surest path, its weakest state and its interaction", async () => {
        expect(validateRules(RULES)).toEqual([]);
        expect(validateChains(RULES)).toEqual([]);
        expect(await checkCypher(target.db, RULES)).toEqual([]);
        const r = await runRules(target, RULES);
        expect(r.errors).toEqual([]);
        expect(r.findings.map((f) => f.ruleId)).toEqual(["t/start", "t/other"]);
        expect(r.rules.map((x) => [x.id, x.kind])).toContainEqual(["t/end", "consequence"]);
        expect(r.capabilities).toMatchObject([{ ruleId: "t/cap", state: "conditional", interaction: "none" }]);
        expect(r.capabilities![0].steps[1].evidence).toHaveLength(1);
        expect(r.sinks).toMatchObject([{ target: "thing", location: { name: "sink" }, job: { name: "sink" } }]);
        const start = r.findings.find((f) => f.ruleId === "t/start")!;
        expect(r.chains).toMatchObject([
            // `conditional` through the capability is surer than the direct way, which is `unknown`.
            { findingId: start.id, state: "conditional", interaction: "maintainer", steps: [{}, {}, {}] },
            { state: "blocked", interaction: "none", steps: [{ ruleId: "t/other" }, { state: "blocked" }] },
        ]);
        expect(await runRules(target, RULES)).toEqual(r);
    });

    it("leaves the findings as they are, and adds nothing without chain rules", async () => {
        const detection = await runRules(target, RULES.slice(0, 2));
        expect(detection).not.toHaveProperty("chains");
        expect((await runRules(target, RULES)).findings).toEqual(detection.findings);
    });

    it("runs a chain rule alone, with the rules it reads; its sinks need no finding", async () => {
        const { rules, report } = selectRules(RULES, "t/cap");
        expect(rules.map((r) => r.id).sort()).toEqual(["t/cap", "t/start"]);
        const r = await runRules(target, rules, { report });
        expect([r.findings.length, r.capabilities!.length, r.sinks!.length]).toEqual([0, 1, 0]);
        const none = without("t/start", { match: { cypher: `${command("nothing")} RETURN n.id AS id` } });
        const alone = await runRules(target, none.slice(0, 1).concat(none.slice(2)).concat(none[1]));
        expect(alone.sinks).toHaveLength(1);
        expect(alone.chains!.map((c) => c.steps[0].ruleId)).toEqual(["t/other"]);
    });

    it("does not start from a suppressed finding, and never calls a failed rule safe", async () => {
        const quiet = without("t/start", {
            interceptors: [
                "MATCH (n:Node) WHERE n.id = $sink RETURN n.id AS id, 'guard' AS kind, 'ok' AS text, true AS barrier",
            ],
        });
        const r = await runRules(target, quiet);
        expect(r.findings.filter((f) => f.suppression).map((f) => f.ruleId)).toEqual(["t/start"]);
        expect(r.chains!.map((c) => c.state)).toEqual(["blocked"]);
        const odd = await runRules(
            target,
            without("t/end", { links: [{ after: ["t/start"], cypher: step("start", "sink", ", 'maybe' AS state") }] })
        );
        expect(odd.errors).toEqual([{ ruleId: "t/end", message: "a link returned the state 'maybe'" }]);
        const elsewhere = await runRules(
            target,
            without("t/end", { links: [{ after: ["t/start"], cypher: step("start", "middle") }] })
        );
        expect(elsewhere.errors[0].message).toMatch(/must end at one of its sinks/);
    });

    it("refuses wrong rules", () => {
        const problems = (change: object, id = "t/end") => validateRules(without(id, change)).join("\n");
        expect(problems({})).toBe("");
        expect(problems({ links: [] })).toMatch(/'links' must list links/);
        expect(problems({ target: undefined })).toMatch(/'target' must match/);
        expect(problems({ after: ["t/start"] })).toMatch(/'after' applies to graph and flow rules only/);
        expect(problems({ sinks: { cypher: "MATCH (n:Node) RETURN n.id AS id" } })).toMatch(/job/);
        expect(problems({ links: [] }, "t/start")).toMatch(/'links' applies to capability and consequence rules only/);
        expect(validateChains(without("t/other", { after: ["t/cap"] })).join()).toMatch(/cannot follow a capability/);
        expect(validateChains(without("t/cap", { links: [{ after: ["t/end"], cypher: "" }] })).join()).toMatch(
            /nothing follows a consequence/
        );
    });

    it("prints chains under their finding, and keeps them in JSON and SARIF", async () => {
        const r = await runRules(target, RULES);
        const text = formatText(r);
        expect(text).toContain(
            "1 place(s) that publish, 1 chain(s) from a finding to one of them, 1 stopped by a control"
        );
        expect(text).toContain(
            "  leads to thing .github/workflows/a.yml:14:14 [conditional, needs a person of the project]"
        );
        expect(text).toContain("    conditional: start to middle");
        expect(JSON.parse(toJson(r)).chains).toHaveLength(2);
        const run = toSarif(r).runs[0];
        expect(run.results.map((x) => x.properties.chains?.length)).toEqual([1, 1]);
        expect(run.tool.driver.properties.sinks).toHaveLength(1);
        const { rules, report } = selectRules(RULES, "t/end");
        expect(formatText(await runRules(target, rules, { report }))).toContain("HIGH t/end\n  from t/other");
    });

    it("a finding that settings block blocks its chains, which are hidden with it", async () => {
        const unknown = { value: null, source: "unknown", reason: "x" };
        const settings = parseSettings(
            JSON.stringify({
                version: 1,
                repository: "example-org/example",
                githubCom: true,
                checkedAt: "2026-12-31T00:00:00.000Z",
                visibility: { value: "public", source: "api" },
                environments: unknown,
                workflows: { value: [{ path: ".github/workflows/a.yml", state: "disabled_manually" }], source: "api" },
                eventPolicy: unknown,
                targetRuns: unknown,
                defaultTokenPermissions: unknown,
                actionsCanApprovePullRequests: unknown,
                forkPullRequestApproval: unknown,
                shaPinningRequired: unknown,
            })
        );
        const t = await openRepository(dir, { settings });
        try {
            const live = `MATCH (w:Node {type: 'Workflow'})-[:HAS_TRIGGER]->(:Node) WITH DISTINCT w ${command("start")} WHERE n.file = w.file RETURN n.id AS id`;
            const r = await runRules(t, without("t/start", { match: { cypher: live } }));
            const mine = r.chains!.filter((c) => c.steps[0].ruleId === "t/start");
            expect(mine.map((c) => c.state)).toEqual(["blocked"]);
            expect(mine[0].steps[0].text).toMatch(/Not reachable now: the workflow is switched off/);
            expect(hideBlocked(r).chains).toEqual([]);
        } finally {
            await t.db.close();
        }
    });
});
