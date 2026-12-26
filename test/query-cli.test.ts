// The query commands of the CLI: exit codes, packs, formats and timings. Graph commands without a pack are covered by
// graph.test.ts; here only that a missing pack never affects them.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FIXTURES } from "./helpers.js";

const PACK = `${FIXTURES}query-packs/basic`;
const REPO = `${FIXTURES}query-repos/flow`;
const dir = mkdtempSync(join(tmpdir(), "esq-cli-"));
const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir };
delete env.ESPYAL_QUERIES;
const cli = (...args: string[]) => {
    const r = spawnSync("npx", ["tsx", "src/cli.ts", ...args], { encoding: "utf8", env });
    return { code: r.status, out: r.stdout, err: r.stderr };
};
afterAll(() => rmSync(dir, { recursive: true }));

describe("query commands", () => {
    it("use the snapshot in ~/.espyal unless a pack is given; graph commands need none", () => {
        // Newer than any release, so that the test passes with and without a network.
        const home = join(dir, ".espyal", "espyal-queries");
        cpSync(PACK, home, { recursive: true });
        writeFileSync(join(home, "version.txt"), "999.0.0\n");
        expect(cli("rules", "list").out).toContain(home);
        expect(cli("rules", "list", "--queries", PACK).out).not.toContain(home);
        const db = join(dir, "g.db");
        expect(cli("graph", "generate", REPO, "-o", db).code).toBe(0);
        expect(cli("graph", "stats", db).code).toBe(0);
        const f = cli("graph", "findings", db, "--queries", PACK, "--format", "sarif");
        expect(f.code).toBe(0);
        expect(JSON.parse(f.out).runs[0].results.length).toBeGreaterThan(0);
    });

    it("scan: JSON, SARIF to a file, timings on stderr; a pack inside the scanned repository is refused", () => {
        const r = cli("scan", REPO, "--queries", PACK, "--format", "json", "--rules", "flow", "--timings");
        expect(r.code).toBe(0);
        const j = JSON.parse(r.out);
        expect(j.rules.map((x: { id: string }) => x.id)).toEqual(["test/flow", "test/opaque"]);
        expect(j.pack).toEqual({ name: "basic-pack", version: "1.2.3" });
        for (const k of [
            "source parsing",
            "graph construction",
            "rule loading/initialization",
            "security analysis",
            "finding normalization",
            "total",
            "peak RSS",
            "output",
        ])
            expect(r.err).toContain(`[t] ${k}: `);
        const out = join(dir, "r.sarif");
        expect(
            cli("scan", REPO, "--queries", PACK, "--format", "sarif", "-o", out, "--db", join(dir, "s.db")).code
        ).toBe(0);
        const inside = cli("scan", FIXTURES, "--queries", PACK);
        expect(inside.code).toBe(2);
        expect(inside.err).toMatch(/inside the scanned repository/);
    });

    it("rules list and explain", () => {
        const l = cli("rules", "list", "--queries", PACK, "--json");
        expect(l.code).toBe(0);
        expect(JSON.parse(l.out).rules.length).toBe(11);
        expect(cli("rules", "list", "--queries", PACK).out).toMatch(
            /basic-pack@1\.2\.3 .*query API 1, graph schema \[7\]/
        );
        const e = cli("rules", "explain", "test/flow", "--queries", PACK);
        expect(JSON.parse(e.out)).toMatchObject({ id: "test/flow", barriers: [{ reason: /line 10/ }] });
        expect(cli("rules", "explain", "nope", "--queries", PACK).code).toBe(1);
    });

    it("exit codes: 1 usage, 2 incompatible or invalid pack, 3 a rule failed", () => {
        expect(cli("scan", REPO, "--queries", PACK, "--format", "xml").code).toBe(1);
        expect(cli("scan", REPO, "--queries", PACK, "--rules", "nope").code).toBe(1);
        const inc = cli("rules", "list", "--queries", `${FIXTURES}query-packs/incompatible`);
        expect(inc.code).toBe(2);
        expect(inc.err).toMatch(/future-pack@9\.0\.0 declares queryApi 2/);
        expect(cli("rules", "list", "--queries", `${FIXTURES}query-packs/hostile`).code).toBe(2);
        const fail = cli("scan", REPO, "--queries", `${FIXTURES}query-packs/failing`, "--format", "json");
        expect(fail.code).toBe(3);
        expect(JSON.parse(fail.out).errors).toEqual([{ ruleId: "failing/no-node", message: "no node not-a-node" }]);
    });
});
