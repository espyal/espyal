// CLI usage checks found by the release review: the version, numeric options, and `scan --db` on an existing file.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FIXTURES } from "./helpers.js";

const cli = (...args: string[]) => {
    const r = spawnSync("npx", ["tsx", "src/cli.ts", ...args], { encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
};
const dir = mkdtempSync(join(tmpdir(), "espyal-cli-"));
afterAll(() => rmSync(dir, { recursive: true }));

describe("CLI usage", () => {
    it("--version is package.json's version", () => {
        const { version } = JSON.parse(readFileSync("package.json", "utf8"));
        expect(cli("--version").out.trim()).toBe(version);
    });

    it("flow limits must be non-negative integers", () => {
        const db = join(dir, "g.db");
        expect(cli("graph", "generate", `${FIXTURES}query-repos/flow`, "-o", db).code).toBe(0);
        for (const o of ["--max-depth", "--max-call-depth", "--max-paths"]) {
            const r = cli("graph", "flow", db, "--from", "x", o, "abc");
            expect(r.code).toBe(1);
            expect(r.err).toContain(`option '${o} <n>' argument 'abc' is invalid. expected a non-negative integer`);
        }
    });

    it("scan --db refuses an existing file up front, without suggesting a --force it does not have", () => {
        const db = join(dir, "exists.db");
        writeFileSync(db, "");
        const r = cli("scan", `${FIXTURES}query-repos/flow`, "--queries", `${FIXTURES}query-packs/basic`, "--db", db);
        expect(r.code).toBe(1);
        expect(r.err).toBe(`[!] ${db} exists: scan --db never overwrites a database\n`);
    });
});
