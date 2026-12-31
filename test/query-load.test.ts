// Query packs: loading in the sandbox, validation, compatibility and where packs may come from.
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GRAPH_SCHEMAS, type EsqRule } from "../src/query/api.js";
import { loadQueryPack, QueryPackError, readManifest, resolvePack, selectRules } from "../src/query/load.js";
import { cypherProblem, ruleMeta, validateChains, validateRules } from "../src/query/validate.js";
import { SCHEMA_VERSION } from "../src/schema.js";
import { FIXTURES } from "./helpers.js";

const PACKS = `${FIXTURES}query-packs/`;

describe("loading a query pack", () => {
    it("evaluates .esq modules, keeps shared selectors shared, and reads the manifest", async () => {
        const p = await loadQueryPack(`${PACKS}basic`);
        expect(p.errors).toEqual([]);
        expect(p.manifest).toMatchObject({ name: "basic-pack", version: "1.2.3", queryApi: 1, graphSchema: [9] });
        expect(p.rules.map((r) => r.id).sort()).toEqual([
            "test/bounded",
            "test/capped",
            "test/chained",
            "test/definite",
            "test/excluded",
            "test/flow",
            "test/in-action",
            "test/no-summaries",
            "test/opaque",
            "test/trigger",
            "test/zero-hop",
        ]);
        const flows = p.rules.filter((r) => r.kind === "flow" && r.id !== "test/zero-hop");
        expect(flows[0].sources).toBe(flows[1].sources); // one object, so the engine evaluates it once
    });

    it("sandboxes query modules: no network, builtins, child processes, process controls, environment or functions", async () => {
        const p = await loadQueryPack(`${PACKS}hostile`);
        expect(p.rules.map((r) => r.id).sort()).toEqual([
            "hostile/a",
            "hostile/b",
            "hostile/builtin",
            "hostile/c",
            "hostile/env",
            "hostile/ok",
        ]);
        const byId = (id: string) => p.rules.find((r) => r.id === id)!;
        expect(byId("hostile/env").description).toBe("env: ");
        expect(byId("hostile/builtin").description).toBe("undefined");
        const errs = p.errors.join("\n");
        for (const m of [
            /rules\/(ok|dup)\.esq: hostile\/ok: rule id already used in rules\/(ok|dup)\.esq/,
            /rules\/fetch\.esq: fetch is not defined/,
            /rules\/fs\.esq: esq: can't import "node:fs"/,
            /rules\/child\.esq: esq: can't import "node:child_process"/,
            /rules\/exit\.esq: esq: process\.exit is not available/,
            /rules\/function\.esq: default\.match\.run: a function isn't data/,
            /hostile\/write\.match\[0\]\.cypher: 'SET' is not allowed/,
            /hostile\/two\.match\[0\]\.cypher: more than one statement/,
            /hostile\/call\.match\[0\]\.cypher: 'CALL' is not allowed/,
            /hostile\/unbound\.match\[0\]\.cypher: \$x is not bound by 'uses'/,
            /hostile\/cycle\.match\[0\]\.uses\.self: selector 'uses' cycle/,
            /hostile\/no-id\.match\[0\]\.cypher: must RETURN id/,
            /hostile\/param\.interceptors\[0\]: \$source is not a parameter here \(\$sink \$path\)/,
            /hostile\/meta: 'severity' must be/,
            /hostile\/meta: 'references' must list at least one source/,
            /hostile\/flagged\.match\[0\]\.cypher: \$flagged is not bound by 'uses' \(\$flagged needs 'after'\)/,
            /hostile\/end: unknown end kind 'nowhere'/,
            /hostile\/a: 'after' cycle hostile\/a -> hostile\/b -> hostile\/a/,
            /hostile\/c: 'after' names unknown rule 'hostile\/nope'/,
        ])
            expect(errs).toMatch(m);
    });

    it("refuses imports outside the pack root", async () => {
        const p = await loadQueryPack(`${PACKS}escape`);
        expect(p.rules).toEqual([]);
        expect(p.errors.join("\n")).toMatch(/can't import "\.\.\/\.\.\/basic\/lib\/common\.esq"/);
    });

    it("refuses a symlink in the pack that leads outside it (the permission model would follow it)", async () => {
        const dir = mkdtempSync(join(tmpdir(), "esq-link-"));
        try {
            cpSync(`${PACKS}escape`, join(dir, "pack"), { recursive: true });
            mkdirSync(join(dir, "pack/lib"));
            symlinkSync(`${PACKS}basic/lib/common.esq`, join(dir, "pack/lib/common.esq"));
            writeFileSync(join(dir, "pack/rules/outside.esq"), 'export * from "../lib/common.esq";\n');
            const p = await loadQueryPack(join(dir, "pack"));
            expect(p.errors.join("\n")).toMatch(/can't import "\.\.\/lib\/common\.esq"/);
        } finally {
            rmSync(dir, { recursive: true });
        }
    });

    it("kills a module that does not finish", async () => {
        await expect(loadQueryPack(`${PACKS}loop`, { timeoutMs: 2000 })).rejects.toThrow(/killed after 2000 ms/);
    });

    it("refuses an incompatible pack, naming both sides' versions", async () => {
        const msg =
            /future-pack@9\.0\.0 declares queryApi 2 and graphSchema \[9\]; this espyal provides queryApi 1 and graph schema 9/;
        expect(() => readManifest(`${PACKS}incompatible`)).toThrow(msg);
        await expect(loadQueryPack(`${PACKS}incompatible`)).rejects.toBeInstanceOf(QueryPackError);
        expect(GRAPH_SCHEMAS).toContain(SCHEMA_VERSION);
    });
});

describe("where packs come from", () => {
    it("uses --queries, then ESPYAL_QUERIES, never the current directory", () => {
        expect(resolvePack(`${PACKS}basic`, undefined, {})).toMatch(/query-packs\/basic$/);
        expect(resolvePack(undefined, undefined, { ESPYAL_QUERIES: `${PACKS}hostile` })).toMatch(/hostile$/);
        expect(() => resolvePack("/nonexistent/pack", undefined, {})).toThrow(/not a directory.*--queries <dir>/);
    });

    it("refuses a pack inside the scanned repository, also through a symlink", () => {
        expect(() => resolvePack(`${PACKS}basic`, FIXTURES, {})).toThrow(/inside the scanned repository/);
        expect(() => resolvePack(`${PACKS}basic`, `${PACKS}basic`, {})).toThrow(/inside the scanned repository/);
        const dir = mkdtempSync(join(tmpdir(), "esq-"));
        try {
            symlinkSync(`${PACKS}basic`, join(dir, "pack"));
            expect(() => resolvePack(join(dir, "pack"), FIXTURES, {})).toThrow(/inside the scanned repository/);
            expect(resolvePack(join(dir, "pack"), `${FIXTURES}query-repos/flow`, {})).toMatch(/basic$/);
        } finally {
            rmSync(dir, { recursive: true });
        }
    });
});

describe("validation", () => {
    const rule = {
        id: "x/y",
        kind: "graph",
        name: "n",
        message: "m",
        description: "d",
        severity: "low",
        invariant: "i",
        remediation: "r",
        references: ["ref"],
        match: { cypher: "MATCH (n:Node) RETURN n.id AS id" },
    };

    it("accepts a complete rule and reports each missing or wrong field", () => {
        expect(validateRules([rule])).toEqual([]);
        expect(validateRules([{ ...rule, name: "" }])).toEqual(["x/y: 'name' is required"]);
        expect(validateRules([rule, rule])).toEqual(["x/y: duplicate rule id"]);
        expect(validateRules([{ ...rule, id: "../x" }])[0]).toMatch(/'id' must match/);
        expect(validateRules([{ ...rule, requires: { relationships: ["HAS_TRIGGER", "NOPE"] } }])).toEqual([
            "x/y: 'requires' names relationship 'NOPE', which graph schema does not have",
        ]);
        expect(validateRules([{ ...rule, accept: "definite" }])).toEqual(["x/y: 'accept' applies to flow rules only"]);
        expect(validateRules([{ ...rule, bounds: { maxDepth: 0, other: 1 } }])).toEqual([
            "x/y: bound 'maxDepth' must be a positive integer",
            "x/y: unknown bound 'other'",
        ]);
        expect(validateRules([{ ...rule, exclusions: ["MATCH (n:Node {id: $sink}) RETURN n.name AS x"] }])).toEqual([
            "x/y.exclusions[0]: must RETURN id",
        ]);
        const flagged = { ...rule, match: { cypher: "MATCH (n:Node) WHERE n.id IN $flagged RETURN n.id AS id" } };
        expect(validateRules([{ ...flagged, after: ["a/b"] }])).toEqual([]);
        expect(validateChains([{ ...flagged, after: ["a/b"] }] as EsqRule[])).toEqual([
            "x/y: 'after' names unknown rule 'a/b'",
        ]);
    });

    it("allows only one read statement", () => {
        expect(cypherProblem("MATCH (n:Node) WHERE n.name = 'CREATE; DROP' RETURN n.id AS id")).toBeNull();
        expect(cypherProblem("MATCH (n:Node) RETURN n.id AS id, n.offset AS o")).toBeNull();
        for (const q of [
            "MATCH (n:Node) DETACH DELETE n RETURN n.id AS id",
            "COPY Node TO '/tmp/x.csv'",
            "LOAD FROM '/etc/passwd' RETURN *",
            "MATCH (n:Node) MERGE (m:Node {id: 'x'}) RETURN n.id AS id",
            "EXPORT DATABASE '/tmp/x'",
        ])
            expect(cypherProblem(q)).not.toBeNull();
    });

    it("refuses a named path inside EXISTS, which LadybugDB silently evaluates to false", () => {
        const named =
            "MATCH (s:Node) WHERE EXISTS { MATCH p = (s)-[:FLOWS_TO*1..4]->(e:Node {type: 'Expression'}) WHERE ALL(h IN rels(p) WHERE h.idx = 0) } RETURN s.id AS id";
        expect(cypherProblem(named)).toMatch(/named path inside EXISTS/);
        for (const ok of [
            "MATCH (s:Node) WHERE EXISTS { MATCH (s)-[:FLOWS_TO*1..4 (r, n | WHERE r.idx = 0)]->(e:Node {type: 'E'}) } RETURN s.id AS id",
            "MATCH (s:Node) WHERE EXISTS { MATCH (s)-[r:FLOWS_TO]->(e:Node) WHERE e.line = (s.line + 1) } RETURN s.id AS id",
            "MATCH p = (s:Node)-[:FLOWS_TO*1..2]->(e:Node) WHERE ALL(h IN rels(p) WHERE h.idx = 0) RETURN s.id AS id",
        ])
            expect(cypherProblem(ok)).toBeNull();
    });

    it("takes red as an optional boolean and carries it into the metadata", () => {
        expect(validateRules([{ ...rule, red: true }])).toEqual([]);
        expect(validateRules([{ ...rule, red: "yes" }])).toEqual(["x/y: 'red' must be true or false"]);
        expect(ruleMeta({ ...rule, red: true } as EsqRule)).toMatchObject({ red: true });
        expect(ruleMeta(rule as EsqRule)).not.toHaveProperty("red");
    });

    it("selects rules by rule set and id, running the rules they chain after", () => {
        const rules = [
            { ...rule, id: "a/1", ruleset: ["s"] },
            { ...rule, id: "a/2" },
            { ...rule, id: "a/3", after: ["a/2"] },
        ] as EsqRule[];
        expect(selectRules(rules).report).toEqual(["a/1", "a/2", "a/3"]);
        expect(selectRules(rules, "s").rules.map((r) => r.id)).toEqual(["a/1"]);
        expect(selectRules(rules, "s,a/2").report).toEqual(["a/1", "a/2"]);
        const chained = selectRules(rules, "a/3");
        expect(chained.rules.map((r) => r.id)).toEqual(["a/2", "a/3"]);
        expect(chained.report).toEqual(["a/3"]);
        expect(() => selectRules(rules, "nope")).toThrow(/no rule or rule set named nope/);
    });
});
