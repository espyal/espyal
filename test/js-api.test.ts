// Phase 9 T2b: GitHub API clients and fetch in JavaScript actions, and runner-file records written by a helper
// function per call site. The API client made by getOctokit / new Octokit is github-script's `github` (its requests
// are CALLS to the octokit ExternalReference of the endpoint, results without inflow); paginate links to the endpoint
// it is given; fetch's Response reaches what json() / text() return. Inline sources, never executed.
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/generate.js";
import { FlowGraph } from "../src/flow.js";
import { helpers } from "./helpers.js";
import { js } from "./js-tools.js";

/** The ExternalReference names the CallExpression with source `code` calls. */
const callees = (t: ReturnType<typeof js>, code: string) =>
    t.g
        .out(t.ast("CallExpression", code), "CALLS")
        .map((e) => t.g.node(e.to))
        .map((n) => `${n.type}(${n.name})`)
        .sort();

describe("GitHub API clients in JavaScript actions", () => {
    const t = js(
        [
            'const github = require("@actions/github");',
            'const { Octokit } = require("@octokit/rest");',
            "async function main() {",
            "  const octokit = github.getOctokit(process.env.INPUT_TOKEN);",
            "  const pr = await octokit.rest.pulls.get({ pull_number: 1 });",
            "  const files = await octokit.paginate(octokit.rest.pulls.listFiles, { pull_number: 1 });",
            "  const client = new Octokit({ auth: 'x' });",
            "  const issue = await client.rest.issues.get({ issue_number: 1 });",
            "  use(pr.data.title, files, issue.data.body);",
            "}",
            "main();",
            "",
        ].join("\n")
    );
    it("makes getOctokit() and new Octokit() the octokit client, whose endpoint calls name the endpoint", () => {
        expect(callees(t, "octokit.rest.pulls.get({ pull_number: 1 })")).toEqual([
            "ExternalReference(octokit.rest.pulls.get)",
        ]);
        expect(callees(t, "client.rest.issues.get({ issue_number: 1 })")).toEqual([
            "ExternalReference(octokit.rest.issues.get)",
        ]);
        // The token ends at the client factory's OpaqueCall (an explicit unknown effect).
        expect(t.h.one("OpaqueCall", { name: "github.getOctokit" })).toBeTruthy();
    });
    it("links paginate(endpoint, …) to the endpoint it calls", () => {
        expect(callees(t, "octokit.paginate(octokit.rest.pulls.listFiles, { pull_number: 1 })")).toEqual([
            "ExternalReference(octokit.paginate)",
            "ExternalReference(octokit.rest.pulls.listFiles)",
        ]);
    });
    it("keeps the endpoint result an origin: no inflow from the request arguments", () => {
        const call = t.ast("CallExpression", "octokit.rest.pulls.get({ pull_number: 1 })");
        expect(t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === call)).toEqual([]);
        expect(t.path(call, t.h.one("OpaqueCall", { name: "use" }).id)).not.toBeNull();
    });
});

describe("fetch in JavaScript actions", () => {
    const t = js(
        [
            "async function main() {",
            "  const res = await fetch(`${process.env.GITHUB_API_URL}/repos/o/r/pulls/1/files`, { headers: {} });",
            "  const list = await res.json();",
            "  const body = await res.text();",
            "  use(list[0].filename, body, res.status);",
            "}",
            "main();",
            "",
        ].join("\n")
    );
    const fetchCall = () =>
        t.ast("CallExpression", "fetch(`${process.env.GITHUB_API_URL}/repos/o/r/pulls/1/files`, { headers: {} })");
    it("carries the Response into what json() and text() return", () => {
        const use = t.h.one("OpaqueCall", { name: "use" }).id;
        expect(t.steps(t.path(fetchCall(), t.ast("MemberExpression", "list[0].filename")))).toContain(
            "CallExpression(res.json())"
        );
        expect(t.path(fetchCall(), use)).not.toBeNull();
        expect(t.path(fetchCall(), t.ast("CallExpression", "res.text()"))).not.toBeNull();
    });
    it("ends the request's arguments at an OpaqueCall, and the Response has no inflow", () => {
        expect(t.h.one("OpaqueCall", { name: "fetch" })).toBeTruthy();
        expect(t.g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === fetchCall())).toEqual([]);
    });
});

describe.each([
    ["a static delimiter", ["  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<END\\n${value}\\nEND\\n`);"]],
    [
        "a random delimiter repeated as a line",
        [
            '  const d = `ghadelimiter_${require("crypto").randomUUID()}`;',
            "  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}<<${d}\\n${value}\\n${d}\\n`);",
        ],
    ],
])("runner-file records written by a helper function, per call site (%s)", (_, body) => {
    const sources = [
        {
            path: ".github/workflows/w.yml",
            text: [
                "on: issues",
                "jobs:",
                "  j:",
                "    runs-on: ubuntu-latest",
                "    steps:",
                "      - id: a",
                "        uses: ./.github/actions/a",
                '      - run: echo "${{ steps.a.outputs.text }}" "${{ steps.a.outputs.kind }}"',
                "",
            ].join("\n"),
        },
        {
            path: ".github/actions/a/action.yml",
            text: "name: a\noutputs:\n  kind:\n    description: k\n  text:\n    description: t\nruns:\n  using: node20\n  main: index.js\n",
        },
        {
            path: ".github/actions/a/index.js",
            text: [
                'const fs = require("fs");',
                'const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));',
                "function put(name, value) {",
                ...body,
                "}",
                'put("kind", process.env.KIND);',
                'put("text", event.issue.body);',
                "",
            ].join("\n"),
        },
    ];
    const r = buildGraph(sources, "x");
    const g = r.graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    // A step with an id: each named GITHUB_OUTPUT record is the step's CallOutput of that name (Q5).
    const output = (name: string) => h.one("CallOutput", { name, file: ".github/workflows/w.yml" }).id;
    const event = () => h.one("ContextProperty", { name: "github.event" }).id;
    const reaches = (from: string, to: string) => f.trace({ from: [from], to: [to] }).paths.length > 0;
    it("names each site's record with its literal argument, filled only from that site's value", () => {
        expect(reaches(event(), output("text"))).toBe(true);
        expect(reaches(event(), output("kind"))).toBe(false);
    });
});

describe("a helper call that is not substituted keeps the record of unknown name", () => {
    const sources = (extra: string) => [
        {
            path: ".github/workflows/w.yml",
            text: "on: issues\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - id: a\n        uses: ./.github/actions/a\n",
        },
        { path: ".github/actions/a/action.yml", text: "name: a\nruns:\n  using: node20\n  main: index.js\n" },
        {
            path: ".github/actions/a/index.js",
            text: `const fs = require("fs");\nfunction put(name, value) {\n  fs.appendFileSync(process.env.GITHUB_OUTPUT, \`\${name}=\${value}\\n\`);\n}\nput("kind", "bug");\n${extra}`,
        },
    ];
    const unnamed = (extra: string) =>
        [...buildGraph(sources(extra), "x").graph.nodes.values()].filter(
            (n) => n.type === "ResourceVersion" && n.name === null
        ).length;
    it("only when some call is not substituted (a spread argument)", () => {
        expect(unnamed("")).toBe(0);
        expect(unnamed('put(...["x", "y"]);\n')).toBe(1);
    });
});

describe("computed module specifiers", () => {
    const t = js("const m = process.env.MOD;\nconst x = require(m);\nimport(m).then(() => 0);\nuse(x);\n");
    it("flow into the unresolved module they select (require and import())", () => {
        const env = t.h.one("EnvironmentEntry", { name: "MOD" }).id;
        const mods = t.h.all("UnresolvedReference").filter((n) => t.g.props(n.id).kind === "module");
        expect(mods).toHaveLength(2);
        for (const u of mods) expect(t.kinds(t.path(env, u.id))?.at(-1)).toBe("selector/ARGUMENT");
    });
});
