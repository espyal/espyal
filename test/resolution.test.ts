import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildGraph, discover, generate } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import type { NodeRow } from "../src/schema.js";
import { FIXTURES, helpers, single } from "./helpers.js";

const EXPR = "github-actions-expression";
const MAIN = ".github/workflows/main.yml";
const CALLEE = ".github/workflows/callee.yml";
const GREET = ".github/actions/greet/action.yml";
const INNER = ".github/actions/inner/action.yml";

/** Every expression reference: its path, where its expression sits, and each REFERS_TO target. */
function references(g: Graph) {
    const h = helpers(g, []);
    const parent = new Map(g.edges.filter((e) => e.rel === "SON").map((e) => [e.to, e.from]));
    const expressionOf = (id: string) => {
        let x = id;
        while (g.node(parent.get(x)!).language === EXPR) x = parent.get(x)!;
        return h.into(x, "CONTAINS")[0];
    };
    return g.edges
        .filter((e) => e.rel === "REFERS_TO" && g.node(e.from).language === EXPR)
        .map((e) => {
            const x = expressionOf(e.from);
            const p = JSON.parse(e.props!);
            return {
                ref: e.key!,
                file: x.file,
                at: h.props(x).path as string,
                resolution: p.resolution as string,
                props: p,
                from: e.from,
                target: g.node(e.to),
            };
        });
}

describe("expression reference resolution", () => {
    const r = generate(`${FIXTURES}phase2`);
    const g = r.graph;
    const h = helpers(g, r.sources);
    const refs = references(g);
    const find = (file: string, at: string, ref: string) => {
        const hits = refs.filter((x) => x.file === file && x.at === at && x.ref === ref);
        if (!hits.length) throw new Error(`no reference ${ref} at ${file} ${at}`);
        return hits;
    };
    const one = (file: string, at: string, ref: string) => {
        const [x, ...more] = find(file, at, ref);
        expect(more, `${ref} at ${at}`).toEqual([]);
        return x;
    };
    const job = (name: string, file = MAIN) => h.one("Job", { name, file });
    const step = (id: string, file = MAIN) => h.all("Step", { file }).find((s) => h.props(s).id === id)!;
    const decl = (owner: string, type: string, name: string) =>
        h.out(owner, "DECLARES").find((n) => n.type === type && n.name === name)!;

    it("resolves env with step > job > workflow precedence, and a step's own env against its outer scope", () => {
        const s = single(
            [
                "on: push",
                "env: { A: wf, B: wf, C: wf }",
                "jobs:",
                "  j:",
                "    env: { A: job, B: job }",
                "    outputs:",
                "      o: ${{ env.A }}",
                "    steps:",
                "      - env:",
                "          A: step",
                "          SELF: ${{ env.A }}",
                "        run: echo ${{ env.A }} ${{ env.B }} ${{ env.C }}",
                "",
            ].join("\n"),
            ".github/workflows/w.yml"
        );
        const all = references(s.graph);
        const at = (path: string) =>
            all
                .filter((x) => x.at === path)
                .map((x) => [x.ref, x.resolution, x.target.type, x.target.value ?? x.target.name, owner(x.target)]);
        const owner = (n: NodeRow) => s.h.into(n.id, "DECLARES")[0]?.type;
        expect(at("jobs.j.steps[0].run")).toEqual([
            ["env.A", "exact", "EnvVar", "A", "Step"],
            ["env.B", "exact", "EnvVar", "B", "Job"],
            ["env.C", "exact", "EnvVar", "C", "Workflow"],
        ]);
        // Hard negative: the step's own `A` is not visible to its own env values.
        expect(at("jobs.j.steps[0].env.SELF")).toEqual([["env.A", "exact", "EnvVar", "A", "Job"]]);
        expect(at("jobs.j.outputs.o")).toEqual([["env.A", "exact", "EnvVar", "A", "Job"]]);
    });

    it("classifies undeclared env as runtime (an opaque earlier step may set it) or unresolved", () => {
        expect(one(MAIN, "jobs.build.steps[3].run", "env.UNSET")).toMatchObject({
            resolution: "runtime",
            target: { type: "Context", name: "env", layer: "synthetic" },
        });
        expect(one(MAIN, "jobs.build.outputs.late", "env.LATER").resolution).toBe("runtime");
        const s = single(
            "on: push\njobs:\n  j:\n    steps:\n      - run: echo ${{ env.NONE }}\n",
            ".github/workflows/w.yml"
        );
        const [x] = references(s.graph);
        expect([x.resolution, x.target.type, s.h.props(x.target).reason]).toEqual([
            "unresolved",
            "UnresolvedReference",
            "no environment variable NONE is declared in scope",
        ]);
    });

    it("resolves workflow inputs, workflow_call secrets and composite action inputs to their own declarations", () => {
        const target = h.out(h.one("Trigger", { name: "workflow_dispatch" }).id, "DECLARES")[0];
        expect(one(MAIN, "jobs.build.env.JOBONLY", "inputs.target")).toMatchObject({ resolution: "exact", target });
        const call = h.one("Trigger", { name: "workflow_call", file: CALLEE });
        const level = decl(call.id, "Input", "level");
        const token = h.out(call.id, "DECLARES").find((n) => n.name === "token")!;
        expect(one(CALLEE, "jobs.work.steps[0].run", "inputs.level")).toMatchObject({
            resolution: "exact",
            target: level,
        });
        expect(one(CALLEE, "jobs.work.steps[0].run", "secrets.token")).toMatchObject({
            resolution: "exact",
            target: token,
        });
        // greet and inner both declare `name`; inside greet, inputs.name is greet's.
        const greet = h.one("Action", { name: "Greet" });
        const inner = h.one("Action", { name: "Inner" });
        const x = one(GREET, "runs.steps[1].with.text", "inputs.name");
        expect(x.target).toEqual(decl(greet.id, "Input", "name"));
        expect(x.target.id).not.toBe(decl(inner.id, "Input", "name").id);
        expect(one(CALLEE, "jobs.work.steps[0].run", "inputs.nope")).toMatchObject({
            resolution: "unresolved",
            target: { type: "UnresolvedReference" },
        });
    });

    it("gives an input declared by two triggers two candidates", () => {
        const s = single(
            "on:\n  workflow_dispatch:\n    inputs: { v: {} }\n  workflow_call:\n    inputs: { v: { type: string } }\njobs:\n  j:\n    steps:\n      - run: echo ${{ inputs.v }}\n",
            ".github/workflows/w.yml"
        );
        const all = references(s.graph);
        expect(all.map((x) => [x.resolution, x.target.type, s.h.props(x.target).trigger])).toEqual([
            ["multiple", "Input", "workflow_dispatch"],
            ["multiple", "Input", "workflow_call"],
        ]);
    });

    it("resolves step and job outputs, and leaves run-step outputs to runtime", () => {
        const g1 = step("g1");
        const message = one(MAIN, "jobs.build.outputs.greeting", "steps.g1.outputs.message");
        expect(message).toMatchObject({ resolution: "exact", target: { type: "CallOutput", name: "message" } });
        expect(h.into(message.target.id, "DECLARES")).toEqual([g1]);
        expect(one(MAIN, "jobs.call.with.level", "needs.build.outputs.greeting").target).toEqual(
            decl(job("build").id, "Output", "greeting")
        );
        expect(one(CALLEE, "on.workflow_call.outputs.result.value", "jobs.work.outputs.r").target).toEqual(
            decl(job("work", CALLEE).id, "Output", "r")
        );
        const run = one(CALLEE, "jobs.work.outputs.r", "steps.s.outputs.r");
        expect(run).toMatchObject({ resolution: "runtime", target: step("s", CALLEE) });
        expect(run.props.unresolved).toBe("outputs.r");
        expect(one(MAIN, "jobs.build.steps[4].if", "steps.g1.outcome")).toMatchObject({
            resolution: "exact",
            target: g1,
            props: { member: "outcome" },
        });
    });

    it("resolves built-in contexts to synthetic platform declarations", () => {
        const title = one(MAIN, "jobs.build.steps[0].with.name", "github.event.pull_request.title").target;
        expect(title).toMatchObject({ type: "ContextProperty", layer: "synthetic", file: null });
        expect(h.props(title)).toEqual({ context: "github", provider: "github" });
        const github = h.into(title.id, "DECLARES")[0];
        expect([github.type, github.name, h.props(github).provider]).toEqual(["Context", "github", "github"]);
        const actor = one(GREET, "inputs.greeting.default", "github.actor");
        expect(actor.target.name).toBe("github.actor");
    });

    it("rejects contexts and declarations that are not visible where the expression is evaluated", () => {
        const invalid = (file: string, at: string, ref: string, reason: RegExp) => {
            const x = one(file, at, ref);
            expect([x.resolution, x.target.type]).toEqual(["invalid", "Context"]);
            expect(x.props.reason).toMatch(reason);
        };
        invalid(MAIN, "jobs.build.steps[4].if", "secrets.TOKEN", /secrets context is not available/);
        invalid(MAIN, "jobs.build.env.BAD", "env.WF", /env context is not available/);
        invalid(GREET, "runs.steps[2].run", "secrets.NOPE", /secrets context is not available/);
        invalid(MAIN, "jobs.build.steps[3].run", "steps.later.outputs.x", /step later has not run/);
        invalid(MAIN, "jobs.after.steps[0].run", "needs.build.outputs.greeting", /not a direct dependency/);
        // Hard negatives: nothing points at the inaccessible declarations.
        const forbidden = new Set([step("later").id, job("build").id, decl(job("build").id, "Output", "greeting").id]);
        for (const x of refs.filter((x) => x.at.startsWith("jobs.after") || x.ref === "steps.later.outputs.x"))
            expect(forbidden.has(x.target.id), x.ref).toBe(false);
    });

    it("never binds a step of another job", () => {
        const x = one(MAIN, "jobs.after.steps[0].run", "steps.g1.outputs.message");
        expect([x.resolution, x.target.type, x.props.reason]).toEqual([
            "unresolved",
            "UnresolvedReference",
            "no step with id g1 in this job",
        ]);
    });

    it("keeps external values as identities: secrets, variables, external outputs", () => {
        expect(one(MAIN, "jobs.call.secrets.token", "secrets.DEPLOY")).toMatchObject({
            resolution: "external",
            target: { type: "Secret", name: "DEPLOY", layer: "synthetic" },
        });
        expect(one(MAIN, "jobs.after.steps[0].run", "vars.REGION").target).toMatchObject({
            type: "Variable",
            name: "REGION",
        });
        expect(one(CALLEE, "jobs.work.steps[0].run", "secrets.OTHER").resolution).toBe("external");
        const ext = one(MAIN, "jobs.build.steps[3].run", "steps.ext.outputs.result");
        expect(ext).toMatchObject({ resolution: "external", target: { type: "CallOutput", name: "result" } });
        const [from] = g.edges
            .filter((e) => e.rel === "BINDS_OUTPUT" && e.to === ext.target.id)
            .map((e) => g.node(e.from));
        expect([from.type, from.name, h.props(from)]).toEqual([
            "ExternalReference",
            "result",
            { kind: "output", of: "actions/github-script@v7" },
        ]);
        expect(h.into(ext.target.id, "DECLARES")).toEqual([step("ext")]);
        expect(one(MAIN, "jobs.after-remote.steps[0].run", "needs.remote.outputs.thing").resolution).toBe("external");
    });

    it("keeps the known part of a dynamically indexed reference and marks the rest", () => {
        const [x] = find(MAIN, "jobs.build.steps[3].run", "steps[?].outputs.x");
        expect(x).toMatchObject({ resolution: "dynamic", target: { type: "Context", name: "steps" } });
        expect(x.props.unresolved).toBe("[?].outputs.x");
        // The index is a reference of its own.
        expect(find(MAIN, "jobs.build.steps[3].run", "matrix.os").map((y) => y.resolution)).toEqual(["exact", "exact"]);
        const s = single(
            "on: push\njobs:\n  j:\n    strategy:\n      matrix: ${{ fromJSON(github.event.inputs.m) }}\n    steps:\n      - run: echo ${{ matrix.k }}\n",
            ".github/workflows/w.yml"
        );
        const m = references(s.graph).find((y) => y.ref === "matrix.k")!;
        expect([m.resolution, m.target.name]).toEqual(["dynamic", "matrix"]);
    });

    it("resolves matrix variables, including keys an include entry adds", () => {
        const os = one(MAIN, "jobs.build.steps[3].run", "matrix.extra").target;
        expect([os.type, h.props(os).source]).toEqual(["MatrixVariable", "include"]);
        expect(h.into(os.id, "DECLARES")).toEqual([job("build")]);
        // In a composite action, matrix and env come from the caller.
        expect(one(GREET, "runs.steps[2].run", "matrix.os")).toMatchObject({ resolution: "dynamic" });
        expect(one(GREET, "runs.steps[2].run", "env.CALLER")).toMatchObject({ resolution: "dynamic" });
    });

    it("never omits a reference: every one has a target", () => {
        const exprRefs = new Set(refs.map((x) => x.from));
        for (const n of g.nodes.values())
            if (n.language === EXPR && (n.type === "ContextAccess" || n.type === "IndexAccess")) {
                const parentIsAccess = g.edges.some(
                    (e) => e.rel === "SON" && e.to === n.id && e.key === "expr" && g.node(e.from).type === "IndexAccess"
                );
                if (!parentIsAccess) expect(exprRefs.has(n.id), h.code(n)).toBe(true);
            }
    });
});

describe("inter-file invocation bindings", () => {
    const r = generate(`${FIXTURES}phase2`);
    const g = r.graph;
    const h = helpers(g, r.sources);
    const step = (id: string, file = MAIN) => h.all("Step", { file }).find((s) => h.props(s).id === id)!;
    const job = (name: string) => h.one("Job", { name, file: MAIN });
    const binds = (rel: "BINDS_INPUT" | "BINDS_OUTPUT", site: string) =>
        g.edges
            .filter((e) => e.rel === rel && JSON.parse(e.props!).site === site)
            .map((e) => [
                g.node(e.from).type,
                g.node(e.from).name ?? g.node(e.from).value,
                g.node(e.to).type,
                g.node(e.to).name,
                g.node(e.to).file,
                JSON.parse(e.props!),
            ]);
    const greet = h.one("Action", { name: "Greet" });
    const input = (owner: string, name: string) =>
        h.out(owner, "DECLARES").find((n) => n.type === "Input" && n.name === name)!;

    it("binds composite action arguments and defaults per invocation", () => {
        const g1 = step("g1").id;
        const g2 = step("g2").id;
        expect(binds("BINDS_INPUT", g1)).toEqual([
            ["Argument", "name", "Input", "name", GREET, { site: g1 }],
            ["DefaultValue", "Hello ${{ github.actor }}", "Input", "greeting", GREET, { site: g1, default: true }],
        ]);
        expect(binds("BINDS_INPUT", g2)).toEqual([
            ["Argument", "name", "Input", "name", GREET, { site: g2 }],
            ["Argument", "greeting", "Input", "greeting", GREET, { site: g2 }],
        ]);
        // One shared definition, separate arguments.
        const args = (site: string) => h.out(site, "DECLARES").filter((n) => n.type === "Argument");
        expect(
            args(g1)
                .map((a) => a.id)
                .some((id) => args(g2).some((b) => b.id === id))
        ).toBe(false);
        expect(h.out(input(greet.id, "greeting").id, "HAS_DEFAULT").map((d) => d.value)).toEqual([
            "Hello ${{ github.actor }}",
        ]);
        // The default's own expression is evaluated in the action.
        expect(h.into(h.all("Expression", { file: GREET })[0].id, "HAS_EXPRESSION")[0].type).toBe("DefaultValue");
    });

    it("gives each invocation its own outputs", () => {
        const outs = (site: string) => h.out(site, "DECLARES").filter((n) => n.type === "CallOutput");
        const [m1, m2] = [outs(step("g1").id), outs(step("g2").id)];
        expect(m1.map((o) => o.name)).toEqual(["message", "inner"]);
        expect(m2.map((o) => o.name)).toEqual(["message", "inner"]);
        expect(m1[0].id).not.toBe(m2[0].id);
        const message = h.out(greet.id, "DECLARES").find((n) => n.type === "Output" && n.name === "message")!;
        expect(
            h
                .out(message.id, "BINDS_OUTPUT")
                .map((n) => n.id)
                .sort()
        ).toEqual([m1[0].id, m2[0].id].sort());
        // steps.g2.outputs.message is g2's, not g1's.
        const ref = references(g).find((x) => x.ref === "steps.g2.outputs.message")!;
        expect(ref.target.id).toBe(m2[0].id);
    });

    it("binds reusable workflow inputs, explicit and inherited secrets, defaults and outputs", () => {
        const callee = h.one("Trigger", { name: "workflow_call", file: CALLEE });
        const call = job("call").id;
        const inherit = job("inherit").id;
        expect(binds("BINDS_INPUT", call)).toEqual([
            ["Argument", "level", "Input", "level", CALLEE, { site: call }],
            ["Argument", "token", "Input", "token", CALLEE, { site: call }],
            ["DefaultValue", "fast", "Input", "mode", CALLEE, { site: call, default: true }],
        ]);
        expect(binds("BINDS_INPUT", inherit)).toEqual([
            ["DefaultValue", "info", "Input", "level", CALLEE, { site: inherit, default: true }],
            ["DefaultValue", "fast", "Input", "mode", CALLEE, { site: inherit, default: true }],
            ["Argument", "inherit", "Input", "token", CALLEE, { site: inherit, inherited: true }],
        ]);
        expect(h.props(h.out(call, "DECLARES").find((n) => n.name === "token")!).kind).toBe("secret");
        expect(binds("BINDS_OUTPUT", call)).toEqual([
            ["Output", "result", "CallOutput", "result", MAIN, { site: call }],
        ]);
        const result = references(g).find((x) => x.ref === "needs.call.outputs.result")!;
        expect(h.into(result.target.id, "DECLARES")).toEqual([job("call")]);
        expect(
            h
                .out(callee.id, "DECLARES")
                .filter((n) => n.type === "Input")
                .map((n) => n.name)
        ).toEqual(["level", "mode", "token"]);
    });

    it("binds nested local invocations at their own site", () => {
        const nested = step("nested", GREET).id;
        const inner = h.one("Action", { name: "Inner" });
        expect(binds("BINDS_INPUT", nested)).toEqual([["Argument", "text", "Input", "text", INNER, { site: nested }]]);
        expect(h.out(nested, "CALLS_ACTION")).toEqual([inner]);
        expect(references(g).find((x) => x.ref === "steps.nested.outputs.out")!.target).toMatchObject({
            type: "CallOutput",
            name: "out",
        });
    });

    it("detects recursive invocations without expanding them", () => {
        const cyclic = g.edges.filter((e) => e.rel === "CALLS_ACTION" && e.props?.includes('"cyclic":true'));
        expect(cyclic.map((e) => g.node(e.from).file).sort()).toEqual([
            ".github/actions/loop/action.yml",
            ".github/actions/ping/action.yml",
            ".github/actions/pong/action.yml",
        ]);
        expect(h.all("Diagnostic").filter((d) => d.name === "CYCLIC_INVOCATION")).toHaveLength(3);
        // Non-cyclic local calls are not flagged.
        expect(
            g.edges.filter((e) => e.rel === "CALLS_ACTION" && e.to === greet.id).every((e) => e.props === null)
        ).toBe(true);
    });

    it("keeps arguments of missing and external callees, without inventing their definitions", () => {
        const missing = h
            .all("Step", { file: MAIN })
            .find((s) => h.out(s.id, "CALLS_ACTION")[0]?.type === "UnresolvedReference")!;
        expect(h.out(missing.id, "DECLARES").map((n) => [n.type, n.name])).toEqual([["Argument", "a"]]);
        expect(binds("BINDS_INPUT", missing.id)).toEqual([]);
        const ext = step("ext").id;
        const [script] = binds("BINDS_INPUT", ext);
        expect(script.slice(0, 5)).toEqual(["Argument", "script", "ExternalReference", "script", null]);
        const identity = g.edges.find((e) => e.rel === "BINDS_INPUT" && JSON.parse(e.props!).site === ext)!.to;
        expect(h.into(identity, "DECLARES").map((n) => n.name)).toEqual(["actions/github-script@v7"]);
        expect(binds("BINDS_INPUT", job("remote").id).map((b) => b[2])).toEqual(["ExternalReference"]);
    });
});

describe("graph integrity with expressions and bindings", () => {
    const sources = discover(`${FIXTURES}phase2`).map((path) => ({
        path,
        text: readFileSync(`${FIXTURES}phase2/${path}`, "utf8"),
    }));
    const { graph: g } = buildGraph(sources, "phase2");
    const h = helpers(g, sources);

    it("has no dangling relationships and builds identical ids and edges in any file order", () => {
        expect(g.dangling()).toEqual([]);
        const again = buildGraph([...sources].reverse(), "phase2").graph;
        // Repository -> File CONTAINS carries the input order (generate() always sorts); everything else must match.
        const sig = (x: Graph) =>
            x.edges
                .filter((e) => !e.from.startsWith("Repository_"))
                .map((e) => JSON.stringify(e))
                .sort();
        expect([...again.nodes.keys()].sort()).toEqual([...g.nodes.keys()].sort());
        expect(sig(again)).toEqual(sig(g));
        expect(buildGraph(sources, "phase2").graph.edges).toEqual(g.edges);
    });

    it("traces every expression node to its YAML file and scalar", () => {
        for (const n of g.nodes.values()) {
            if (n.language !== EXPR || n.layer !== "ast") continue;
            let x = n.id;
            const up = (id: string) => g.edges.find((e) => e.rel === "SON" && e.to === id)!.from;
            while (g.node(x).language === EXPR) x = up(x);
            const scalar = g.node(x);
            expect(scalar.type).toBe("Scalar");
            expect(n.file).toBe(scalar.file);
            expect(n.startOffset!).toBeGreaterThanOrEqual(scalar.startOffset!);
            expect(n.endOffset!).toBeLessThanOrEqual(scalar.endOffset!);
            if (n.type === "ContextAccess") expect(h.code(n)).toBe(n.name);
        }
    });

    it("ties every binding to exactly one invocation site", () => {
        for (const e of g.edges.filter((e) => e.rel === "BINDS_INPUT" || e.rel === "BINDS_OUTPUT")) {
            const site = g.node(JSON.parse(e.props!).site);
            expect(["Step", "Job"]).toContain(site.type);
            const local = e.rel === "BINDS_INPUT" ? g.node(e.from) : g.node(e.to);
            if (local.type === "Argument" || local.type === "CallOutput")
                expect(h.into(local.id, "DECLARES")).toEqual([site]);
        }
    });

    it("does not resolve across repositories", () => {
        const a = generate(`${FIXTURES}repo`).graph;
        // repo's ci.yml uses ./.github/actions/setup (its own) and ./missing/action; phase2's actions are not visible.
        const names = [...a.nodes.values()].filter((n) => n.type === "Action").map((n) => n.name);
        expect(names).toEqual(["Setup"]);
        const lone = buildGraph(
            [
                {
                    path: ".github/workflows/w.yml",
                    text: "on: push\njobs:\n  j:\n    steps:\n      - uses: ./.github/actions/greet\n",
                },
            ],
            "other"
        ).graph;
        const [target] = [...lone.nodes.values()].filter((n) => n.type === "UnresolvedReference");
        expect(JSON.parse(target.props!).reason).toBe("no action.yml or action.yaml in .github/actions/greet");
    });
});
