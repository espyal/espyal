// Phase 6, Stages 6–7: local JavaScript actions. Entry modules (pre / main / post), inputs as INPUT_ variables and
// core.getInput, undeclared `with:` keys, input / step-env precedence, step outputs through GITHUB_OUTPUT records into
// the step's CallOutput and on to later `steps.<id>.outputs` references, two invocations of one action kept apart, post
// entries at job end, STATE_, the event payload, and the entries Espyal cannot analyse. Exact paths through the
// context-sensitive trace. Fixtures are inert (parsed, never executed).
import { describe, expect, it } from "vitest";
import { buildGraph, generate } from "../src/generate.js";
import { nodeId } from "../src/schema.js";
import { FIXTURES } from "./helpers.js";
import { invariants, tools } from "./js-tools.js";

const WF = ".github/workflows/io.yml";
const ECHO = ".github/actions/echo";
const r = generate(`${FIXTURES}phase6-actions/io`);
const g = r.graph;
const t = tools(g, r.sources);
const { h } = t;
/** The `i`-th node of `type` in `file` whose source text is `code`. */
const at = (type: string, file: string, code: string, i = 0) => {
    const n = h.all(type, { file }).filter((x) => h.code(x) === code)[i];
    if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file}`);
    return n.id;
};
const step = (sid: string) => h.one("Step", { file: WF, name: sid }).id;
const arg = (name: string, i = 0) => h.all("Argument", { name, file: WF })[i].id;
const input = (name: string) => h.one("Input", { name, file: WF }).id;
const ref = (code: string, i = 0) => at("IndexAccess", WF, code, i);
const env = (name: string, file: string) => h.one("EnvironmentEntry", { name, file, language: "javascript" }).id;
const path = (a: string, b: string, context: string[] = []) => t.path(a, b, context);
/** Nodes of a path as `Type(name|code) [call-string length]`. */
const steps = (p: ReturnType<typeof path>) =>
    p &&
    p.nodes.map((n) => {
        const x = g.node(n.id);
        const label = x.layer === "ast" && x.language === "javascript" ? h.code(x) : (x.name ?? "");
        return `${x.type}(${label.replace(/\s+/g, " ")}) ${n.context.length}`;
    });

describe("JavaScript action entries (J1)", () => {
    it("links the action to its main, post and (recognised, not run) pre modules", () => {
        const action = h.one("Action", { name: "echo" }).id;
        const exec = g.out(action, "EXECUTES").map((e) => [e.key, g.node(e.to).type, g.node(e.to).name, e.props]);
        expect(exec).toEqual([
            [
                "pre",
                "Module",
                `${ECHO}/setup.js`,
                JSON.stringify({ run: false, reason: "pre is not run for local actions (J1)" }),
            ],
            ["main", "Module", `${ECHO}/index.js`, null],
            ["post", "Module", `${ECHO}/cleanup.js`, null],
        ]);
        expect(h.props(g.node(action))).toMatchObject({ using: "node20", program: "analysed" });
        // pre never runs for a local action: its exportVariable gives no runner state, its getInput no binding.
        expect(h.all("RunnerResource").filter((n) => n.name === "PRE")).toEqual([]);
        expect(g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === env("INPUT_V", `${ECHO}/setup.js`))).toEqual([]);
        expect(t.f.boundary(at("ParamExp", WF, "$PRE"), "backward").kind).toBe("unknown-variable");
    });

    it("explains an action's argv[2+]: the runner passes no arguments (J3)", () => {
        const argv = h.one("ProcessArgument", { name: "argv[2]", file: `${ECHO}/index.js` });
        expect(t.f.boundary(argv.id, "backward")).toEqual({
            kind: "no-arguments",
            detail: `argv[2] of ${ECHO}/index.js: the runner starts a JavaScript action as \`node <entry>\`, with no further arguments`,
        });
    });
});

describe("YAML input -> JavaScript action input -> named output -> later YAML reference (scenario 1)", () => {
    it("follows inputs.first through with: v, INPUT_V / getInput, setOutput into steps.a.outputs.x", () => {
        const p = path(input("first"), ref("steps.a.outputs.x"))!;
        expect(steps(p)).toEqual([
            "Input(first) 0",
            "IndexAccess() 0",
            "Expression() 0",
            "Argument(v) 0",
            "Input(v) 1",
            "EnvironmentEntry(INPUT_V) 1",
            'CallExpression(core.getInput("v")) 1',
            'VariableDeclarator(v = core.getInput("v")) 1',
            "Identifier(v) 1",
            "CallOutput(x) 0",
            "IndexAccess() 0",
        ]);
        expect(t.kinds(p)).toEqual([
            "value/REFERS_TO",
            "value/CONTAINS",
            "value/HAS_EXPRESSION",
            "value/BINDS_INPUT/enter",
            "value/INPUT",
            "transform/ENV",
            "value/DECLARE",
            "value/REACHES",
            "value/RECORD/exit",
            "value/REFERS_TO",
        ]);
        const calls = p.edges.filter((e) => e.call).map((e) => [e.via, e.call, e.site]);
        expect(calls).toEqual([
            ["BINDS_INPUT", "enter", step("a")],
            ["RECORD", "exit", step("a")],
        ]);
        expect(p.certainty).toBe("definite");
        // The record into the step's CallOutput (bind()'s, provider callee), written by the setOutput call.
        const co = p.nodes.at(-2)!.id;
        expect(h.props(g.node(co))).toEqual({ provider: "callee", opaque: false });
        const writes = g.edges
            .filter((e) => e.rel === "WRITES" && e.to === co)
            .map((e) => [g.node(e.from).type, e.key, e.props]);
        expect(writes).toEqual([["FileWrite", "x", JSON.stringify({ kind: "append", channel: "GITHUB_OUTPUT" })]]);
        // And on into the later step's env: and command text.
        expect(path(input("first"), h.one("EnvVar", { name: "AX" }).id)).not.toBeNull();
    });

    it("keeps two invocations apart: a's value never reaches steps.b.outputs.x, nor b's steps.a.outputs.x", () => {
        expect(path(input("first"), ref("steps.b.outputs.x"))).toBeNull();
        expect(path(input("second"), ref("steps.a.outputs.x"))).toBeNull();
        expect(path(arg("v", 0), ref("steps.b.outputs.x"))).toBeNull();
        expect(path(arg("v", 1), ref("steps.a.outputs.x"))).toBeNull();
        const pb = path(input("second"), ref("steps.b.outputs.x"))!;
        expect(pb.edges.filter((e) => e.call).map((e) => [e.call, e.site])).toEqual([
            ["enter", step("b")],
            ["exit", step("b")],
        ]);
        // One module, shared: the record edges into the two CallOutputs differ only by their site.
        const records = g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.from === at("Identifier", `${ECHO}/index.js`, "v", 1))
            .map((e) => [g.node(e.to).type, JSON.parse(e.props!).site])
            .filter(([type]) => type === "CallOutput");
        expect(records.map(([, s]) => s).sort()).toEqual([step("a"), step("b")].sort());
    });

    it("binds an undeclared with: key to INPUT_<KEY> at its site, into an undeclared (readable) output (J2, J4)", () => {
        const p = path(arg("extra"), ref("steps.a.outputs.undeclared"))!;
        expect(steps(p)).toEqual([
            "Argument(extra) 0",
            "EnvironmentEntry(INPUT_EXTRA) 1",
            "MemberExpression(process.env.INPUT_EXTRA) 1",
            "CallOutput(undeclared) 0",
            "IndexAccess() 0",
        ]);
        expect(p.edges.map((e) => [e.via, e.call ?? null, e.site ?? null])).toEqual([
            ["INPUT", "enter", step("a")],
            ["ENV", null, null],
            ["RECORD", "exit", step("a")],
            ["REFERS_TO", null, null],
        ]);
        const co = h
            .all("CallOutput", { name: "undeclared" })
            .find((n) => g.out(step("a"), "DECLARES").some((e) => e.to === n.id))!;
        expect(h.props(co)).toEqual({ provider: "callee", declared: false, opaque: false });
        // The reference resolves to it (no longer "the callee declares no output").
        const refs = g
            .out(ref("steps.a.outputs.undeclared"), "REFERS_TO")
            .map((e) => [e.to, JSON.parse(e.props!).resolution]);
        expect(refs).toEqual([[co.id, "exact"]]);
    });

    it("gives inputs precedence over the step's env (J2): env INPUT_V never reaches, env INPUT_LOOSE does", () => {
        const shadowed = h.one("EnvVar", { name: "INPUT_V" }).id;
        expect(g.edges.filter((e) => e.rel === "FLOWS_TO" && e.from === shadowed)).toEqual([]);
        expect(path(shadowed, env("INPUT_V", `${ECHO}/index.js`))).toBeNull();
        expect(t.f.boundary(shadowed, "forward").kind).toBe("action-environment");
        const loose = h.one("EnvVar", { name: "INPUT_LOOSE" }).id;
        const p = path(loose, h.one("StandardStream", { file: `${ECHO}/index.js`, name: "stdout" }).id)!;
        expect(steps(p)).toEqual([
            "EnvVar(INPUT_LOOSE) 0",
            "EnvironmentEntry(INPUT_LOOSE) 1",
            "MemberExpression(process.env.INPUT_LOOSE) 1",
            "StandardStream(stdout) 1",
        ]);
        expect(p.edges[0]).toMatchObject({ via: "SCOPES", channel: "environment", call: "enter", site: step("a") });
    });

    it("binds a declared input at the definition level (no site): each site's Argument enters the Input", () => {
        const e = g.edges.filter((x) => x.rel === "FLOWS_TO" && x.to === env("INPUT_V", `${ECHO}/index.js`));
        expect(e.map((x) => [g.node(x.from).type, x.props])).toEqual([
            ["Input", JSON.stringify({ kind: "value", certainty: "definite", via: "INPUT", channel: "environment" })],
        ]);
    });
});

describe("post entries (J1) and STATE_ (J3, J5)", () => {
    it("runs post at job end: its exportVariable never reaches a later step's env", () => {
        const posted = h.all("ResourceVersion").filter((n) => n.name === "POSTED");
        expect(posted).toHaveLength(2); // one per invocation
        for (const v of posted)
            expect(h.props(v)).toMatchObject({
                certainty: "possible",
                reason: "written by the action's post entry, which runs at job end (J1): no later step sees it",
            });
        const read = at("ParamExp", WF, "$POSTED");
        expect(g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === read)).toEqual([]);
        expect(path(input("first"), read)).toBeNull();
    });

    it("binds getState in post to the state its own invocation's main saved", () => {
        const getState = at("CallExpression", `${ECHO}/cleanup.js`, 'core.getState("started")');
        const p = path(input("first"), getState)!;
        expect(steps(p)!.slice(-4)).toEqual([
            "Identifier(v) 1",
            "ResourceVersion(started) 0",
            "EnvironmentEntry(STATE_started) 1",
            'CallExpression(core.getState("started")) 1',
        ]);
        expect(p.edges.slice(-3).map((e) => [e.via, e.call ?? null, e.site ?? null])).toEqual([
            ["RECORD", "exit", step("a")],
            ["STATE", "enter", step("a")],
            ["ENV", null, null],
        ]);
        // Each invocation's post sees its own main's state only: the enter edges carry the version's own step.
        const into = g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.to === env("STATE_started", `${ECHO}/cleanup.js`))
            .map((e) => [h.props(g.node(e.from)).after, JSON.parse(e.props!).site]);
        expect(into.sort()).toEqual(
            [
                [step("a"), step("a")],
                [step("b"), step("b")],
            ].sort()
        );
    });
});

describe("entries Espyal does not analyse", () => {
    const wf = (uses: string, extra = "") =>
        `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - id: s\n        uses: ${uses}\n        with: { v: '\${{ github.head_ref }}' }\n${extra}`;
    const meta = (main: string) => `name: a\ninputs:\n  v: {}\nruns:\n  using: node24\n  main: ${main}\n`;
    const build = (files: Record<string, string>) => {
        const sources = Object.entries(files).map(([p, text]) => ({ path: p, text }));
        const b = buildGraph(sources, "x");
        return { ...b, ...tools(b.graph, sources) };
    };
    const end = (b: ReturnType<typeof build>) => {
        const head = b.h.all("ContextProperty").find((n) => n.name === "github.head_ref")!;
        return b.f.trace({ from: [head.id] }).paths[0].end;
    };

    it("links a missing entry to an UnresolvedReference and keeps the action-program boundary", () => {
        const b = build({ ".github/workflows/w.yml": wf("./act"), "act/action.yml": meta("dist/index.js") });
        const action = b.h.one("Action", { name: "a" }).id;
        const [e] = b.g.out(action, "EXECUTES");
        expect([e.key, b.g.node(e.to).type, b.h.props(b.g.node(e.to))]).toEqual([
            "main",
            "UnresolvedReference",
            {
                kind: "entry",
                reason: "no file act/dist/index.js in the repository (or not a JavaScript file Espyal parses)",
            },
        ]);
        expect(b.h.props(b.g.node(action)).program).toBe("missing");
        expect(end(b)).toEqual({
            kind: "action-program",
            detail: "input of a node24 action, read by its program (not analysed)",
        });
        invariants(b.g);
    });

    it("links an oversized (bundled) or unparsable entry to its File, with the File's explanation", () => {
        const big = `// ${"x".repeat(2 ** 20)}\nconsole.log(process.env.INPUT_V);\n`;
        for (const [text, why] of [
            [big, "notParsed"],
            ["const = ;\n", "parseError"],
        ] as const) {
            const b = build({
                ".github/workflows/w.yml": wf("./act"),
                "act/action.yml": meta("index.js"),
                "act/index.js": text,
            });
            const action = b.h.one("Action", { name: "a" }).id;
            const [e] = b.g.out(action, "EXECUTES");
            expect([e.key, b.g.node(e.to).type, b.g.node(e.to).name]).toEqual(["main", "File", "act/index.js"]);
            expect(b.h.props(b.g.node(e.to))[why]).toBeTruthy();
            // A fatal syntax error leaves no Module either: the program is not analysed.
            expect(b.h.props(b.g.node(action)).program).toBe("not-parsed");
            expect(end(b).kind).toBe("action-program");
            invariants(b.g);
        }
    });

    it("keeps an external actions/github-script opaque (its script is not parsed, J8)", () => {
        const b = build({
            ".github/workflows/w.yml": wf(
                "actions/github-script@v7",
                "        env: { X: '${{ github.event.issue.title }}' }\n"
            ),
        });
        expect(b.h.all("Module")).toEqual([]);
        expect(end(b).kind).toBe("external-input");
        invariants(b.g);
    });

    it("reports an unread input of an analysed action as unused, and its declared output as a declaration", () => {
        const b = build({
            ".github/workflows/w.yml": wf("./act", "      - run: echo ${{ steps.s.outputs.o }}\n"),
            "act/action.yml":
                "name: a\ninputs:\n  v: {}\noutputs:\n  o: {}\nruns:\n  using: node24\n  main: index.js\n",
            "act/index.js": 'console.log("nothing read");\n',
        });
        expect(end(b)).toEqual({
            kind: "unused",
            detail: "input v of a node24 action: its analysed program reads no INPUT_ variable of this name, by name or computed",
        });
        const out = b.h.one("Output", { name: "o" }).id;
        expect(b.f.boundary(out, "backward")).toEqual({
            kind: "declared-output",
            detail: "output o of a node24 action: a declaration; its analysed program writes the value (GITHUB_OUTPUT)",
        });
    });
});

describe("the event payload and context (J6)", () => {
    const b = (() => {
        const sources = [
            {
                path: ".github/workflows/w.yml",
                text: "on: pull_request_target\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: ./act\n        env: { E: '${{ toJSON(github.event) }}' }\n",
            },
            { path: "act/action.yml", text: "name: a\nruns:\n  using: node16\n  main: main.js\n" },
            {
                path: "act/main.js",
                text: [
                    'const github = require("@actions/github");',
                    'const fs = require("fs");',
                    "const { context } = github;",
                    "console.log(context.payload.pull_request.title, context.sha);",
                    'const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));',
                    "console.log(event.issue.body);",
                    "",
                ].join("\n"),
            },
        ];
        const x = buildGraph(sources, "x");
        return { ...x, ...tools(x.graph, sources) };
    })();
    const event = () => b.h.one("ContextProperty", { name: "github.event" });

    it("reads context.payload and the GITHUB_EVENT_PATH file as Phase 2's github.event", () => {
        // The id Phase 2 gives `${{ github.event }}` (gha/semantics.ts synthetic()), so expression reads meet it.
        expect(event().id).toBe(nodeId("ContextProperty", "github-actions", "github.event"));
        expect(b.h.props(event())).toEqual({ context: "github", provider: "github" });
        const exprRef = b.h.all("IndexAccess").find((n) => b.g.out(n.id, "REFERS_TO").some((e) => e.to === event().id));
        expect(exprRef).toBeDefined(); // the workflow's own `github.event` reference resolves to the same node
        expect(
            b.g.edges.filter((e) => e.rel === "DECLARES" && e.to === event().id).map((e) => b.g.node(e.from).name)
        ).toEqual(["github"]);
        expect(b.steps(b.path(event().id, b.ast("MemberExpression", "context.payload.pull_request.title")))).toEqual([
            "ContextProperty(github.event)",
            "MemberExpression(context.payload)",
            "MemberExpression(context.payload.pull_request)",
            "MemberExpression(context.payload.pull_request.title)",
        ]);
        expect(b.steps(b.path(event().id, b.ast("MemberExpression", "event.issue.body")))).toEqual([
            "ContextProperty(github.event)",
            'FileRead(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))',
            'CallExpression(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))',
            'CallExpression(JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")))',
            'VariableDeclarator(event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")))',
            "Identifier(event)",
            "MemberExpression(event.issue)",
            "MemberExpression(event.issue.body)",
        ]);
        // The event file is not job file state: no runner operation for that read.
        expect(b.h.all("RunnerResource").filter((n) => n.name === null || /event/i.test(n.name ?? ""))).toEqual([]);
    });

    it("reads context.sha as the runner variable GITHUB_SHA", () => {
        const sha = b.ast("MemberExpression", "context.sha");
        expect(b.origins(sha)).toEqual(["platform RunnerVariable(GITHUB_SHA)"]);
    });
    it("satisfies the JavaScript invariants", () => invariants(b.g));
});

describe("the env context and toolkit file commands", () => {
    const sources = [
        {
            path: ".github/workflows/w.yml",
            text: [
                "on: issues",
                "jobs:",
                "  j:",
                "    runs-on: x",
                "    steps:",
                '      - run: echo "X=${{ github.event.issue.title }}" >> "$GITHUB_ENV"',
                "      - id: plain",
                "        uses: ./act",
                "      - id: own",
                "        uses: ./act",
                "        env: { X: own }",
                "      - run: echo ok",
                "",
            ].join("\n"),
        },
        { path: "act/action.yml", text: "name: a\nruns:\n  using: node24\n  main: main.mjs\n" },
        {
            path: "act/main.mjs",
            text: [
                'import * as core from "@actions/core";',
                'import "./helper.mjs";',
                "core.setOutput(process.env.NAME, process.env.X);",
                'core.addPath("/opt/tool/bin");',
                "",
            ].join("\n"),
        },
        {
            path: "act/helper.mjs",
            text: 'import fs from "node:fs";\nfs.appendFileSync("log.txt", "one");\nfs.appendFileSync("log.txt", "two");\n',
        },
    ];
    const b = buildGraph(sources, "x");
    const x = tools(b.graph, sources);
    const st = (sid: string) => x.h.one("Step", { name: sid }).id;
    const envX = x.h.one("EnvironmentEntry", { name: "X", language: "javascript" }).id;

    it("lets an earlier step's GITHUB_ENV record reach the action's process.env, unless the step's own env: wins (Q3)", () => {
        const into = b.graph.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.to === envX)
            .map((e) => [b.graph.node(e.from).type, JSON.parse(e.props!)])
            .sort((p, q) => (p[0] > q[0] ? -1 : 1));
        expect(into).toEqual([
            [
                "ResourceVersion",
                {
                    kind: "value",
                    certainty: "definite",
                    via: "STATE",
                    channel: "environment",
                    call: "enter",
                    site: st("plain"),
                },
            ],
            [
                "EnvVar",
                {
                    kind: "value",
                    certainty: "definite",
                    via: "SCOPES",
                    channel: "environment",
                    call: "enter",
                    site: st("own"),
                },
            ],
        ]);
        const title = x.h.one("ContextProperty", { name: "github.event.issue.title" }).id;
        const p = x.path(title, envX)!;
        expect(p.edges.at(-1)).toMatchObject({ via: "STATE", call: "enter", site: st("plain") });
        // Hard negative: no version enters at the step whose own env: X wins (only its EnvVar does, above).
    });

    it("gives a setOutput with a computed name an unknown-name record (Phase 5), and addPath a GITHUB_PATH line", () => {
        const sym = x.h
            .all("RunnerResource")
            .filter((n) => x.h.props(n).kind === "output" && x.h.props(n).scope === st("plain"));
        expect(sym.map((n) => [n.name, x.h.props(n).symbolic])).toEqual([[null, true]]);
        const path = x.h.all("RunnerResource").filter((n) => x.h.props(n).kind === "path");
        // One resource per name and job; a version per invocation.
        expect(path.map((n) => [n.name, x.h.props(n).scope])).toEqual([
            ["/opt/tool/bin", x.h.one("Job", { name: "j" }).id],
        ]);
        expect(b.graph.out(path[0].id, "DECLARES")).toHaveLength(2);
    });

    it("orders an imported module's operations after the entry's, in their own order, conditional (position unknown)", () => {
        const [log] = x.h.all("RunnerResource").filter((n) => n.name === "log.txt");
        const vs = b.graph
            .out(log.id, "DECLARES")
            .map((e) => x.h.props(b.graph.node(e.to)))
            .filter((p) => p.after === st("plain"));
        expect(vs.map((p) => [p.order, p.certainty])).toEqual([
            [2, "possible"],
            [3, "possible"],
        ]);
    });

    it("satisfies the invariants", () => invariants(b.graph));
});

describe("graph properties", () => {
    it("is deterministic and satisfies the invariants", () => {
        const again = generate(`${FIXTURES}phase6-actions/io`).graph;
        expect(JSON.stringify([...again.nodes.values()])).toBe(JSON.stringify([...g.nodes.values()]));
        expect(JSON.stringify(again.edges)).toBe(JSON.stringify(g.edges));
        invariants(g);
    });
});
