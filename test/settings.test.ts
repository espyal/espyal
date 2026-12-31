// Settings of a repository on GitHub: fetching them, reading the document, and what the graph and the rules make of them.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
    eventState,
    fetchSettings,
    githubApi,
    githubRequest,
    originRepository,
    parseSettings,
    type RepositorySettings,
} from "../src/github/settings.js";
import type { EsqRule } from "../src/query/api.js";
import { formatText, toSarif } from "../src/query/format.js";
import { hideBlocked, openRepository, runRules } from "../src/query/run.js";
import { generate } from "../src/generate.js";
import { helpers } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "espyal-settings-"));
afterAll(() => rmSync(dir, { recursive: true }));
const NOW = new Date("2026-12-31T12:00:00Z");
const WF = ".github/workflows/pr.yml";

/** GitHub with these answers; every other path is refused. */
const github = (answers: Record<string, unknown>) => {
    const asked: string[] = [];
    const request = async (path: string) => {
        asked.push(path);
        const key = path.replace("/repos/o/r", "");
        return key in answers ? { status: 200, body: answers[key] } : { status: 403, body: null };
    };
    return { asked, request };
};
const RUNS = "/actions/runs?event=pull_request_target&created=%3E%3D2026-12-03&per_page=100";
const PUBLIC = {
    "": { visibility: "public" },
    "/environments?per_page=100": { total_count: 0, environments: [] },
    "/actions/workflows?per_page=100": { total_count: 1, workflows: [{ path: WF, state: "active" }] },
};
const run = (conclusion: string | null, path = WF) => ({ path, conclusion });
const policies = (...allowed: (string[] | null)[]) => ({
    "/actions/policies?per_page=100": {
        total_count: allowed.length,
        policies: allowed.map((a) => ({
            enforcement: "active",
            conditions: null,
            rules: a ? [{ type: "restrict_action_events", parameters: { allowed_events: a } }] : [],
        })),
    },
});
const settings = async (answers: Record<string, unknown>, o = {}) =>
    fetchSettings(github(answers).request, "o/r", { now: NOW, ...o });
const target = async (answers: Record<string, unknown>, o = {}) =>
    eventState(await settings({ ...PUBLIC, ...answers }, o), "pull_request_target", WF);

describe("fetching settings", () => {
    it("reads what the default branch requires, and does not take classic protection for none", async () => {
        const branch = async (rules: unknown, protection: unknown) =>
            (
                await settings({
                    ...PUBLIC,
                    "": { visibility: "public", default_branch: "release/1" },
                    "/rules/branches/release%2F1?per_page=100": rules,
                    "/branches/release%2F1": { protection },
                })
            ).defaultBranch;
        const pull = (n: number) => ({ type: "pull_request", parameters: { required_approving_review_count: n } });
        const off = { enabled: false, required_status_checks: { checks: [] } };
        const on = { enabled: true, required_status_checks: { checks: [{ context: "test" }] } };
        const none = { name: "release/1", pullRequest: false, reviews: 0, checks: false };
        expect(await branch([], off)).toEqual({ source: "api", value: none });
        expect(await branch([pull(0), pull(2), { type: "required_status_checks" }], off)).toMatchObject({
            value: { pullRequest: true, reviews: 2, checks: true },
        });
        expect(await branch([], on)).toMatchObject({ source: "unknown", reason: expect.stringMatching(/classic/) });
        expect(await branch([pull(1)], on)).toMatchObject({ value: { reviews: 1, checks: true } });
        expect(await branch({ message: "?" }, off)).toMatchObject({ source: "unknown" });
        expect((await settings(PUBLIC)).defaultBranch).toMatchObject({ source: "unknown" });
        const old = await settings(PUBLIC);
        delete old.defaultBranch;
        expect(parseSettings(JSON.stringify(old))).toEqual(old);
        const wrong = { ...old, defaultBranch: { source: "api", value: { ...none, reviews: "1" } } };
        expect(() => parseSettings(JSON.stringify(wrong))).toThrow(/defaultBranch/);
    });

    it("reads environments page by page, and keeps no reviewer", async () => {
        const rules = [
            { type: "required_reviewers", prevent_self_review: true, reviewers: [{ reviewer: { login: "someone" } }] },
            { type: "wait_timer", wait_timer: 30 },
            { type: "an-app" },
        ];
        const s = await settings({
            ...PUBLIC,
            "/environments?per_page=100": {
                total_count: 2,
                environments: [{ name: "Production", protection_rules: rules, can_admins_bypass: false }],
            },
            "/environments?per_page=100&page=2": {
                environments: [{ name: "dev", deployment_branch_policy: { protected_branches: true } }],
            },
        });
        expect(s.environments).toEqual({
            source: "api",
            value: [
                {
                    name: "Production",
                    reviewers: 1,
                    preventSelfReview: true,
                    adminsCanBypass: false,
                    waitMinutes: 30,
                    customRules: 1,
                    branches: "all",
                },
                {
                    name: "dev",
                    reviewers: 0,
                    preventSelfReview: false,
                    adminsCanBypass: true,
                    waitMinutes: 0,
                    customRules: 0,
                    branches: "protected",
                },
            ],
        });
        expect(JSON.stringify(s)).not.toContain("someone");
        expect(parseSettings(JSON.stringify(s))).toEqual(s);
    });

    it("says why a fact is unknown, and never takes a refusal for an answer", async () => {
        const s = await settings({ "": { visibility: "public" } });
        for (const k of ["environments", "workflows", "eventPolicy", "defaultTokenPermissions"] as const)
            expect(s[k]).toEqual({ value: null, source: "unknown", reason: "GitHub answered 403" });
        const odd = await settings({ ...PUBLIC, "/environments?per_page=100": { message: "?" } });
        expect(odd.environments.source).toBe("unknown");
    });

    it("asks only for public facts without rights, and fails when the repository cannot be read", async () => {
        const g = github(PUBLIC);
        await fetchSettings(g.request, "o/r", { admin: false });
        expect(g.asked).toHaveLength(6);
        await expect(fetchSettings(github({}).request, "o/r")).rejects.toThrow(/HTTP 403/);
        for (const name of ["o", "o/r/x", "../x", "o/..", "o/r?x"])
            await expect(fetchSettings(g.request, name)).rejects.toThrow(/not a repository name/);
    });
});

describe("whether pull_request_target can start a workflow", () => {
    it("from the policies", async () => {
        expect(await target(policies())).toMatchObject({ allowed: "no", source: "api" });
        expect(await target(policies(null))).toMatchObject({ allowed: "no" });
        expect(await target(policies(["push", "pull_request_target"]))).toMatchObject({ allowed: "yes" });
        expect(await target(policies(["push", "pull_request_target"], ["push"]))).toMatchObject({ allowed: "no" });
        const narrow = policies(["pull_request_target"]);
        Object.assign(narrow["/actions/policies?per_page=100"].policies[0], { conditions: { workflow_path: {} } });
        expect(await target(narrow)).toMatchObject({ allowed: "unknown" });
    });

    it("from recent runs, only when they leave no doubt", async () => {
        const seen = (...workflow_runs: unknown[]) => target({ [RUNS]: { workflow_runs } });
        expect(await seen(run("startup_failure"))).toMatchObject({ allowed: "no", source: "observed" });
        expect(await seen(run("failure"))).toMatchObject({ allowed: "yes", source: "observed" });
        expect(await seen(run(null))).toMatchObject({ allowed: "yes" });
        expect(await seen(run("startup_failure"), run("success"))).toMatchObject({ allowed: "yes" });
        // Another workflow runs: this one's file may be broken.
        expect(await seen(run("startup_failure"), run("success", "x.yml"))).toMatchObject({ allowed: "unknown" });
        expect(await seen(run("startup_failure", "x.yml"))).toMatchObject({ allowed: "unknown" });
        expect(await seen()).toMatchObject({ allowed: "unknown" });
        expect(await target({})).toMatchObject({ allowed: "unknown" });
    });

    it("not by GitHub's default in private repositories and on other servers", async () => {
        expect(await target({ "": { private: true }, ...policies() })).toMatchObject({ allowed: "yes" });
        expect(await target(policies(), { githubCom: false })).toMatchObject({ allowed: "yes" });
    });

    it("not for a workflow that is switched off", async () => {
        const off = { total_count: 1, workflows: [{ path: WF, state: "disabled_manually" }] };
        const s = await settings({ ...PUBLIC, "/actions/workflows?per_page=100": off });
        expect(eventState(s, "push", WF)).toMatchObject({ allowed: "no" });
        expect(eventState(s, "push", "other.yml")).toMatchObject({ allowed: "unknown" });
    });
});

describe("the document and the token", () => {
    it("refuses a document that is not valid", async () => {
        const good = await settings(PUBLIC);
        expect(() => parseSettings("{")).toThrow(/not JSON/);
        expect(() => parseSettings("null")).toThrow(/version/);
        expect(() => parseSettings(JSON.stringify({ ...good, version: 2 }))).toThrow(/version 2/);
        const bad = { ...good, environments: { source: "api", value: [{ name: 1 }] }, workflows: undefined };
        expect(() => parseSettings(JSON.stringify(bad))).toThrow(/not valid: environments, workflows/);
    });

    it("sends the token to the API only", async () => {
        const seen: [string, string | undefined][] = [];
        const serve = (handler: Parameters<typeof createServer>[1]) =>
            new Promise<Server>((done) => {
                const s: Server = createServer(handler!).listen(0, "127.0.0.1", () => done(s));
            });
        const port = (s: Server) => (s.address() as AddressInfo).port;
        const other = await serve((q, r) => {
            seen.push(["other", q.headers.authorization]);
            r.end("{}");
        });
        const api = await serve((q, r) => {
            seen.push(["api", q.headers.authorization]);
            r.writeHead(302, { location: `http://127.0.0.1:${port(other)}/` }).end();
        });
        await githubRequest(`http://127.0.0.1:${port(api)}`, "secret")("/repos/o/r");
        expect(seen).toEqual([
            ["api", "Bearer secret"],
            ["other", undefined],
        ]);
        other.close();
        api.close();
        expect(() => githubApi({ GITHUB_API_URL: "http://github.example/api/v3" })).toThrow(/https/);
        expect(githubApi({ GITHUB_API_URL: "https://github.example/api/v3/" })).toEqual({
            url: "https://github.example/api/v3",
            githubCom: false,
            host: "github.example",
        });
    });

    it("finds the repository of the origin remote", () => {
        const at = (url: string) => {
            mkdirSync(join(dir, "git/.git"), { recursive: true });
            writeFileSync(
                join(dir, "git/.git/config"),
                `[remote "x"]\n\turl = https://github.com/no/no\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*\n[branch "main"]\n`
            );
            return originRepository(join(dir, "git"), "github.com");
        };
        for (const url of [
            "git@github.com:o/r.git",
            "https://github.com/o/r",
            "https://user:pw@github.com/o/r.git",
            "ssh://git@github.com/o/r.git",
        ])
            expect(at(url), url).toBe("o/r");
        for (const url of ["https://gitlab.com/o/r", "https://github.com.evil.example/o/r", "/srv/o/r"])
            expect(at(url), url).toBeNull();
        expect(originRepository(join(dir, "none"), "github.com")).toBeNull();
    });
});

// ---- Graph and rules ------------------------------------------------------------------------------------------------

const repository = (name: string, files: Record<string, string>) => {
    for (const [p, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name, p)), { recursive: true });
        writeFileSync(join(dir, name, p), text);
    }
    return join(dir, name);
};
const job = (environment = "") =>
    `jobs:\n  a:\n    runs-on: ubuntu-latest\n${environment}    steps:\n      - run: make\n`;
const base = {
    severity: "low",
    invariant: "i",
    description: "d",
    message: "m",
    remediation: "r",
    references: ["x"],
    kind: "graph",
} as const;
const onEvent = (id: string, event: string): EsqRule => ({
    ...base,
    id,
    name: id,
    match: {
        cypher: `MATCH (w:Node {type: 'Workflow'})-[:HAS_TRIGGER]->(:Node {name: '${event}'}), (w)-[:HAS_JOB]->(j:Node) RETURN j.id AS id`,
    },
});
const RULES: EsqRule[] = [
    onEvent("t/target", "pull_request_target"),
    { ...base, id: "t/job", name: "job", match: { cypher: "MATCH (j:Node {type: 'Job'}) RETURN j.id AS id" } },
    {
        ...base,
        id: "t/after",
        name: "after",
        after: ["t/target"],
        match: { cypher: "MATCH (j:Node {type: 'Job'}) WHERE j.id IN $flagged RETURN j.id AS id" },
    },
];

describe("the graph", () => {
    it("knows the environment of each job, and what protects it", async () => {
        const env = (name: string, extra = {}) => ({ name, ...extra });
        const at = repository("environments", {
            [WF]: `on: push\njobs:\n${[
                ["a", "Prod"],
                ["b", "{ name: open, url: 'https://x' }"],
                ["c", "missing"],
                ["d", "${{ inputs.x }}"],
                ["e", "gated"],
            ]
                .map(([j, e]) => `  ${j}:\n    runs-on: x\n    environment: ${e}\n    steps: [{ run: 'true' }]\n`)
                .join("")}`,
        });
        const s = await settings({
            ...PUBLIC,
            "/environments?per_page=100": {
                total_count: 3,
                environments: [
                    env("prod", { protection_rules: [{ type: "required_reviewers", reviewers: [{}] }] }),
                    env("open", { protection_rules: [{ type: "wait_timer", wait_timer: 5 }] }),
                    env("gated", { protection_rules: [{ type: "app" }] }),
                ],
            },
        });
        const protection = (o = {}) => {
            const r = generate(at, o);
            const h = helpers(r.graph, r.sources);
            return Object.fromEntries(h.all("Job").map((j) => [j.name, h.out(j.id, "USES_ENVIRONMENT")[0].value]));
        };
        expect(protection({ settings: s })).toEqual({
            a: "reviewers",
            b: "none",
            c: "none",
            d: "unknown",
            e: "custom",
        });
        expect(new Set(Object.values(protection()))).toEqual(new Set(["unknown"]));
    });
});

describe("findings behind a blocked trigger", () => {
    const both = repository("both", {
        [WF]: `on: [pull_request_target, push]\n${job()}`,
        ".github/workflows/only.yml": `on: pull_request_target\n${job()}`,
    });
    const scan = async (s?: RepositorySettings, rules = RULES) => {
        const t = await openRepository(both, { settings: s });
        try {
            return await runRules(t, rules);
        } finally {
            await t.db.close();
        }
    };
    const list = (r: Awaited<ReturnType<typeof scan>>) =>
        r.findings.map((f) => `${f.ruleId} ${f.location.file!.slice(18)}${f.blockedBy ? " blocked" : ""}`).sort();

    it("are marked when they need the trigger, or nothing else starts the workflow", async () => {
        const r = await scan(await settings({ ...PUBLIC, ...policies() }));
        expect(r.errors).toEqual([]);
        expect(list(r)).toEqual([
            "t/after only.yml blocked",
            "t/after pr.yml blocked",
            "t/job only.yml blocked",
            "t/job pr.yml",
            "t/target only.yml blocked",
            "t/target pr.yml blocked",
        ]);
        const f = r.findings.find((x) => x.blockedBy)!;
        expect(f.blockedBy).toEqual([
            expect.objectContaining({
                event: "pull_request_target",
                source: "api",
                checkedAt: NOW.toISOString(),
                location: expect.objectContaining({ type: "Trigger", file: f.location.file }),
            }),
        ]);

        const hidden = hideBlocked(r);
        expect(list(hidden)).toEqual(["t/job pr.yml"]);
        expect(hidden.hiddenFindings).toBe(5);
        expect(formatText(hidden)).toContain("5 finding(s) hidden");
        expect(formatText(r)).toContain("not reachable with the present settings: GitHub blocks pull_request_target");
        expect(JSON.stringify(toSarif(r))).toContain('"blockedBy"');
    });

    it("stay when the block is only GitHub's default and not confirmed, with a note", async () => {
        const r = await scan(await settings(PUBLIC));
        expect(list(r).filter((x) => x.endsWith("blocked"))).toEqual([]);
        expect(r.findings).toHaveLength(6);
        expect(r.findings[0].annotations).toEqual([expect.objectContaining({ kind: "setting" })]);
        expect(r.findings.every((f) => f.confidence === "high")).toBe(true);
    });

    it("stay when their rule fails, and nothing changes without settings", async () => {
        const plain = await scan();
        expect(plain.settings).toBeUndefined();
        expect(hideBlocked(plain)).toBe(plain);
        expect(plain.findings).toHaveLength(6);
        const allowed = await scan(await settings({ ...PUBLIC, ...policies(["push", "pull_request_target"]) }));
        expect(allowed.findings).toEqual(plain.findings);
    });
});

describe("the command line", () => {
    it("asks GitHub, hides what is blocked, and shows it on request", async () => {
        const answers: Record<string, unknown> = { ...PUBLIC, ...policies(["push"]) };
        const server: Server = createServer((q, r) => {
            const body = answers[q.url!.replace("/repos/o/r", "")];
            r.writeHead(body ? 200 : 404).end(JSON.stringify(body ?? {}));
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        const { port } = server.address() as AddressInfo;
        const pack = join(dir, "pack");
        mkdirSync(join(pack, "rules"), { recursive: true });
        writeFileSync(
            join(pack, "package.json"),
            JSON.stringify({ name: "p", version: "1.0.0", type: "module", espyal: { queryApi: 1, graphSchema: [9] } })
        );
        writeFileSync(
            join(pack, "rules/a.esq"),
            `export default ${JSON.stringify(onEvent("t/target", "pull_request_target"))};`
        );
        const at = repository("cli", { [WF]: `on: pull_request_target\n${job()}` });
        const { spawn } = await import("node:child_process");
        const cli = (...args: string[]) =>
            new Promise<{ code: number | null; out: string; err: string }>((done) => {
                const env = { ...process.env, GITHUB_API_URL: `http://127.0.0.1:${port}`, GITHUB_TOKEN: "t0ken" };
                const p = spawn("npx", ["tsx", "src/cli.ts", ...args], { env });
                let [stdout, stderr] = ["", ""];
                p.stdout.on("data", (x) => (stdout += x));
                p.stderr.on("data", (x) => (stderr += x));
                p.on("close", (code) => done({ code, out: stdout, err: stderr }));
            });
        const file = join(dir, "settings.json");
        const common = ["--queries", pack, "--format", "json"];
        const [hidden, shown, none, wrote, clash] = await Promise.all([
            cli("scan", at, "--github", "o/r", ...common),
            cli("scan", at, "--github", "o/r", "--show-blocked", ...common),
            cli("scan", at, "--github", ...common),
            cli("github", "settings", "o/r", "-o", file),
            cli("scan", at, "--github", "o/r", "--settings", "x", ...common),
        ]);
        server.close();
        expect(JSON.parse(hidden.out)).toMatchObject({ findings: [], hiddenFindings: 1 });
        expect(JSON.parse(shown.out).findings[0].blockedBy[0].event).toBe("pull_request_target");
        expect(none.err).toMatch(/no origin remote/);
        expect(clash.err).toMatch(/exclude each other/);
        expect(wrote.code).toBe(0);
        expect(hidden.out + shown.out + spawnSync("cat", [file], { encoding: "utf8" }).stdout).not.toContain("t0ken");
        const offline = await cli("scan", at, "--settings", file, ...common);
        expect(JSON.parse(offline.out).hiddenFindings).toBe(1);
    }, 60_000);
});
