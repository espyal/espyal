// Phase 3: data flow. Exact paths, exact origins and forbidden paths, over test/fixtures/phase3 (nested composite
// actions called from two sites, a reusable workflow called from two workflows, a recursive action) and inline graphs.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lbug from "@ladybugdb/core";
import { afterAll, describe, expect, it } from "vitest";
import { buildGraph, discover, generate } from "../src/generate.js";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import type { Graph } from "../src/graph.js";
import { SCHEMA_VERSION, type NodeRow } from "../src/schema.js";
import { GraphDb } from "../src/store.js";
import { wellKnownFunctions } from "@actions/expressions/funcs";
import { ALLOWED, FIXTURES, helpers, single } from "./helpers.js";

const MAIN = ".github/workflows/main.yml";
const SECOND = ".github/workflows/second.yml";
const CALLEE = ".github/workflows/callee.yml";
const WRAP = ".github/actions/wrap/action.yml";
const LEAF = ".github/actions/leaf/action.yml";

function tools(g: Graph) {
    const h = helpers(g, []);
    const f = FlowGraph.fromGraph(g);
    const step = (id: string, file = MAIN) => h.all("Step", { file }).find((s) => h.props(s).id === id)!;
    const node = (type: string, name: string, file?: string) =>
        h.all(type).filter((n) => n.name === name && (!file || n.file === file));
    const one = (type: string, name: string, file?: string) => {
        const r = node(type, name, file);
        if (r.length !== 1) throw new Error(`${r.length} ${type} ${name} ${file ?? ""}`);
        return r[0];
    };
    const decl = (owner: string, type: string, name: string) =>
        h.out(owner, "DECLARES").find((n) => n.type === type && n.name === name)!;
    const script = (s: NodeRow) => h.out(s.id, "EXECUTES")[0];
    /** Shortest path from `a` to `b` in the starting context, or null. */
    const path = (a: string, b: string, context: string[] = []) =>
        f.trace({ from: [a], to: [b], context }).paths[0] ?? null;
    /** Backward origins of `id`: "<type> <name or value>" per path. */
    const origins = (id: string, context: string[] = []) =>
        f
            .trace({ to: [id], context })
            .paths.map((p) => `${p.nodes[0].type} ${p.nodes[0].name ?? g.node(p.nodes[0].id).value}`)
            .sort();
    const ends = (id: string, context: string[] = []) =>
        f.trace({ from: [id], context }).paths.map((p) => p.nodes.at(-1)!.id);
    const kinds = (p: FlowPath) => p.edges.map((e) => `${e.kind}/${e.via}`);
    return { h, f, step, node, one, decl, script, path, origins, ends, kinds };
}

describe("expression transfer models", () => {
    const s = single(
        [
            "on:",
            "  workflow_dispatch:",
            "    inputs: { v: {}, w: {} }",
            "env:",
            "  DIRECT: ${{ inputs.v }}",
            "  FMT: ${{ format('v{0}', inputs.v) }}",
            "  EMB: pre-${{ inputs.v }}-post",
            "  SEL: ${{ inputs.v || inputs.w }}",
            "  PRED: ${{ inputs.v == 'x' }}",
            "  NOT: ${{ !inputs.v }}",
            "  HAS: ${{ contains(inputs.v, 'a') }}",
            "  MEMBER: ${{ fromJSON(inputs.v).a }}",
            "  DYN: ${{ fromJSON(inputs.v)[inputs.w] }}",
            "  FILTER: ${{ fromJSON(inputs.v).*.name }}",
            "  GH: ${{ github.event.issue.title }}",
            "  GHDYN: ${{ github.event[inputs.w] }}",
            "  CONST: ${{ 'literal' }}",
            "  CASE: ${{ case(inputs.v == 'a', inputs.w, 'd') }}",
            "  JOIN: ${{ join(fromJSON(inputs.v), inputs.w) }}",
            "  HASH: ${{ hashFiles(inputs.v) }}",
            "  GROUP: ${{ (inputs.v) }}",
            "jobs: {}",
            "",
        ].join("\n"),
        ".github/workflows/x.yml"
    );
    const t = tools(s.graph);
    const env = (name: string) => t.one("EnvVar", name).id;
    const v = t.one("Input", "v").id;
    const w = t.one("Input", "w").id;
    const route = (from: string, name: string) => {
        const p = t.path(from, env(name));
        return p && { kinds: t.kinds(p), certainty: p.certainty };
    };

    it("passes a direct reference unchanged, and an embedded one as interpolation", () => {
        expect(route(v, "DIRECT")).toEqual({
            kinds: ["value/REFERS_TO", "value/CONTAINS", "value/HAS_EXPRESSION"],
            certainty: "definite",
        });
        expect(route(v, "EMB")!.kinds).toEqual(["value/REFERS_TO", "value/CONTAINS", "interpolate/HAS_EXPRESSION"]);
        expect(route(v, "GROUP")!.kinds).toEqual([
            "value/REFERS_TO",
            "value/SON",
            "value/CONTAINS",
            "value/HAS_EXPRESSION",
        ]);
    });

    it("models each function argument's role", () => {
        expect(route(v, "FMT")!.kinds).toEqual([
            "value/REFERS_TO",
            "transform/SON",
            "value/CONTAINS",
            "value/HAS_EXPRESSION",
        ]);
        expect(t.origins(env("FMT"))).toEqual(["Input v", "Literal v{0}"]); // the template is part of the result
        const fmt = t.path(v, env("FMT"))!;
        expect(fmt.edges[1]).toMatchObject({ function: "format", arg: 1 });
        expect(route(v, "HAS")!.kinds[1]).toBe("predicate/SON");
        expect(route(v, "HASH")!.kinds[1]).toBe("selector/SON");
        expect(route(w, "JOIN")!.kinds[1]).toBe("transform/SON");
        // case(): the predicate decides, the values are alternatives.
        expect(route(v, "CASE")!.kinds.slice(1, 3)).toEqual(["predicate/SON", "predicate/SON"]);
        expect(route(w, "CASE")).toMatchObject({
            kinds: ["value/REFERS_TO", "select/SON", "value/CONTAINS", "value/HAS_EXPRESSION"],
            certainty: "possible",
        });
        expect(t.origins(env("CASE"))).toEqual(["Input v", "Input w", "Literal a", "Literal d"]);
    });

    it("distinguishes selection, predicates, members and dynamic selectors", () => {
        expect(route(v, "SEL")).toMatchObject({ certainty: "possible" });
        expect(route(w, "SEL")!.kinds[1]).toBe("select/SON");
        expect(route(v, "PRED")!.kinds[1]).toBe("predicate/SON");
        expect(route(v, "NOT")!.kinds[1]).toBe("predicate/SON");
        expect(route(v, "MEMBER")!.kinds.slice(1, 3)).toEqual(["transform/SON", "member/SON"]);
        expect(route(v, "FILTER")!.kinds.slice(1, 4)).toEqual(["transform/SON", "member/SON", "member/SON"]);
        expect(route(w, "DYN")!.kinds[1]).toBe("selector/SON");
        // A dynamic index into a platform context: the known prefix, possibly; the index selects.
        expect(t.origins(env("GHDYN"))).toEqual(["ContextProperty github.event", "Input w"]);
        expect(route(w, "GHDYN")!.kinds[1]).toBe("selector/SON");
        expect(t.origins(env("GH"))).toEqual(["ContextProperty github.event.issue.title"]);
    });

    it("gives constant expressions no other origin", () => {
        expect(t.origins(env("CONST"))).toEqual(["Literal literal"]);
    });

    it("has a transfer model for every function GitHub's parser knows", () => {
        const g = single(
            [
                "on: push",
                "jobs:",
                "  j:",
                "    if: ${{ success() || failure() || always() || cancelled() }}",
                "    steps: [{ run: x }]",
                "",
            ].join("\n"),
            ".github/workflows/y.yml"
        ).graph;
        const fns = [...g.nodes.values()].filter((n) => n.type === "FunctionCall");
        expect(fns).toHaveLength(4);
        for (const e of g.edges.filter((e) => e.rel === "FLOWS_TO"))
            expect(JSON.parse(e.props!).kind).not.toBe("unknown");
        // Every function name the parser accepts maps to a model (the source of truth is the package itself).
        const known = Object.keys(wellKnownFunctions);
        expect(known.length).toBeGreaterThan(7);
        const src = readFileSync(new URL("../src/gha/dataflow.ts", import.meta.url), "utf8");
        for (const name of known) expect(src, name).toMatch(new RegExp(`^\\s+${name}: `, "m"));
    });
});

describe("environment data flow", () => {
    const s = single(
        [
            "on: push",
            "env: { A: wf, B: wf-b }",
            "jobs:",
            "  j:",
            "    runs-on: x",
            "    env: { A: job }",
            "    steps:",
            "      - run: echo ${{ env.A }} ${{ env.B }}",
            "        env: { B: '${{ env.A }}' }",
            "      - run: echo ${{ env.LATER }}",
            "  k:",
            "    runs-on: x",
            "    if: ${{ env.A }}",
            "    steps:",
            "      - run: echo ${{ env.A }}",
            "",
        ].join("\n"),
        ".github/workflows/e.yml"
    );
    const t = tools(s.graph);
    const g = s.graph;
    const wf = t.one("Workflow", ".github/workflows/e.yml").id;
    const j = t.one("Job", "j").id;
    const k = t.one("Job", "k").id;
    const steps = (job: string) => t.h.out(job, "HAS_STEP");
    const [s0, s1] = steps(j);
    const [k0] = steps(k);

    it("takes the innermost declaration, and a step's own env from the outer scope", () => {
        const into = (x: NodeRow) =>
            t.f
                .trace({ to: [t.script(x).id] })
                .paths.map((p) => p.nodes[0].id)
                .sort();
        const jobA = t.decl(j, "EnvVar", "A").id;
        const stepB = t.decl(s0.id, "EnvVar", "B").id;
        expect(into(s0)).toEqual([jobA].sort()); // B's value is job A: origin of the step's B is the job's A
        expect(t.path(stepB, t.script(s0).id)).not.toBeNull();
        expect(t.path(jobA, stepB)).not.toBeNull();
        // Hard negatives: the shadowed workflow A, and the workflow B the step's own B hides.
        expect(t.path(t.decl(wf, "EnvVar", "A").id, t.script(s0).id)).toBeNull();
        expect(t.path(t.decl(wf, "EnvVar", "B").id, t.script(s0).id)).toBeNull();
        expect(t.path(t.decl(wf, "EnvVar", "A").id, t.script(k0).id)).not.toBeNull(); // job k has no A of its own
        expect(t.path(jobA, t.script(k0).id)).toBeNull();
    });

    it("keeps runtime environment values and invalid references as explicit ends, never as flows", () => {
        const [late] = t.f.trace({ to: [t.script(s1).id] }).paths;
        expect(late.end.kind).toBe("runtime");
        expect(late.end.detail).toMatch(/GITHUB_ENV/);
        const cond = t.h.out(k, "HAS_CONDITION")[0];
        const [p] = t.f.trace({ to: [cond.id] }).paths;
        expect(p.end.kind).toBe("invalid");
        // No declaration flows into the invalid reference.
        for (const e of g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === p.nodes[0].id)) throw new Error(e.from);
    });

    it("feeds each command's process environment from the variables in scope, separately from its text", () => {
        const sc = t.script(s0);
        const entries = t.h.out(sc.id, "DECLARES").filter((n) => n.type === "EnvironmentEntry");
        expect(entries.map((n) => n.name)).toEqual(["A", "B"]);
        const fed = (entry: NodeRow) => g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === entry.id);
        expect(fed(entries[0]).map((e) => [e.from, JSON.parse(e.props!).channel])).toEqual([
            [t.decl(j, "EnvVar", "A").id, "environment"],
        ]);
        expect(fed(entries[1]).map((e) => e.from)).toEqual([t.decl(s0.id, "EnvVar", "B").id]);
        // Command text: the expressions interpolated into it.
        const text = g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === sc.id).map((e) => JSON.parse(e.props!));
        expect(text).toEqual([
            expect.objectContaining({ kind: "interpolate", channel: "command-text", via: "HAS_EXPRESSION" }),
            expect.objectContaining({ kind: "interpolate", channel: "command-text", via: "HAS_EXPRESSION" }),
        ]);
    });
});

describe("interprocedural data flow", () => {
    const r = generate(`${FIXTURES}phase3`);
    const g = r.graph;
    const t = tools(g);
    const version = t.one("Input", "version", MAIN).id;
    const enabled = t.one("Input", "enabled", MAIN).id;
    const [a, b, run, ext, last] = ["a", "b", "r", "ext"]
        .map((x) => t.step(x))
        .concat([t.h.out(t.one("Job", "build").id, "HAS_STEP")[4]]);
    const inner = t.step("inner", WRAP);
    const job = (name: string, file = MAIN) => t.one("Job", name, file);
    const firstScript = (name: string, file = MAIN) => t.script(t.h.out(job(name, file).id, "HAS_STEP")[0]);
    const callOut = (site: NodeRow, name: string) => t.decl(site.id, "CallOutput", name).id;

    it("binds composite action inputs and returns outputs to the calling site only", () => {
        const p = t.path(t.decl(a.id, "Argument", "text").id, callOut(a, "message"))!;
        expect(p.contextDependent).toBe(true);
        // Enters a, then inner (nested), returns from inner, then from a: matched call string.
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.site])).toEqual([
            ["enter", a.id],
            ["enter", inner.id],
            ["exit", inner.id],
            ["exit", a.id],
        ]);
        expect(p.nodes.map((n) => n.context.length)).toContain(2);
        // Hard negative: the same definitions, invoked at b, never return a's value.
        expect(t.path(t.decl(a.id, "Argument", "text").id, callOut(b, "message"))).toBeNull();
        expect(t.path(version, callOut(b, "message"))).toBeNull();
        expect(t.path(version, callOut(a, "message"))).not.toBeNull();
        expect(t.origins(callOut(b, "message"))).toEqual(["Argument text", "DefaultValue > "]);
    });

    it("keeps nested invocations of one definition apart by their whole call string", () => {
        const leafText = t.one("Input", "text", LEAF).id;
        const leafOut = t.one("Output", "message", LEAF).id;
        expect(t.path(leafText, leafOut)).not.toBeNull();
        // Inner reached through a, or through b: the return goes back to the matching outer caller.
        expect(t.path(leafText, callOut(a, "message"), [a.id, inner.id])).not.toBeNull();
        expect(t.path(leafText, callOut(b, "message"), [a.id, inner.id])).toBeNull();
        expect(t.path(leafText, callOut(b, "message"), [b.id, inner.id])).not.toBeNull();
        expect(t.path(leafText, callOut(a, "message"), [b.id, inner.id])).toBeNull();
        // Immediate-site matching alone would allow these: both start just inside `inner`.
        expect(t.origins(leafText, [b.id, inner.id])).toEqual(["Argument text", "DefaultValue > "]);
        // Without a context the input is reached from every caller (unknown caller), each path saying so.
        const any = t.f.trace({ to: [leafText] }).paths;
        expect(any.some((p) => p.edges.some((e) => e.unknownCaller))).toBe(true);
    });

    it("applies input defaults per invocation site", () => {
        const dv = t.h.all("DefaultValue", { file: WRAP }).find((n) => n.value === "> ")!;
        expect(t.path(dv.id, callOut(a, "message"))).not.toBeNull();
        expect(t.path(dv.id, callOut(b, "message"))).not.toBeNull();
        const fast = t.h.all("DefaultValue").find((n) => n.value === "fast")!;
        const out = g.edges.filter((e) => e.rel === "FLOWS_TO" && e.from === fast.id).map((e) => JSON.parse(e.props!));
        // Plus one edge for an unknown caller, which the traversal takes only without a call string.
        expect(out.filter((p) => !p.call)).toEqual([
            { kind: "value", certainty: "possible", via: "HAS_DEFAULT", callerUnknown: true },
        ]);
        const enters = out.filter((p) => p.call);
        expect(enters.map((p) => [p.call, p.site, p.default]).sort()).toEqual(
            [
                ["enter", job("deploy").id, true],
                ["enter", job("call", SECOND).id, true],
            ].sort()
        );
        // A top-level input's default: possible (the dispatcher may pass a value), no site.
        const one = g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === version).map((e) => JSON.parse(e.props!));
        expect(one).toEqual([{ kind: "value", certainty: "possible", via: "HAS_DEFAULT" }]);
    });

    it("binds reusable workflow inputs and returns its outputs to the calling job only", () => {
        const after = firstScript("after");
        const use = firstScript("use", SECOND);
        const level = t.one("Input", "level", CALLEE).id;
        const p = t.path(version, after.id)!;
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, g.node(e.site as string).name])).toEqual([
            ["enter", "a"],
            ["enter", "inner"],
            ["exit", "inner"],
            ["exit", "a"],
            ["enter", "deploy"],
            ["enter", "s"],
            ["exit", "s"],
            ["exit", "deploy"],
        ]);
        expect(p.certainty).toBe("conditional"); // job build has an `if:`
        // Cross-workflow hard negatives.
        expect(t.path(version, use.id)).toBeNull();
        expect(t.path(t.decl(job("call", SECOND).id, "Argument", "level").id, after.id)).toBeNull();
        expect(t.path(t.decl(job("call", SECOND).id, "Argument", "level").id, use.id)).not.toBeNull();
        expect(t.path(level, use.id)).not.toBeNull();
    });

    it("binds explicit and inherited secrets, and undeclared secrets only where inherited", () => {
        const sc = t.script(t.h.out(job("work", CALLEE).id, "HAS_STEP")[1]);
        // Without a context, the secret input itself is also an origin: a caller outside the repository may pass it.
        expect(t.origins(sc.id)).toEqual(["Input token", "Secret DEPLOY", "Secret TOKEN", "Secret UNDECLARED"]);
        // DEPLOY (explicit, second.yml) and TOKEN (inherited, main.yml) reach `secrets.token`; UNDECLARED only from main.
        // In second.yml's invocation (no inherit) the undeclared secret has no binding: an unbound implicit input.
        expect(t.origins(sc.id, [job("call", SECOND).id])).toEqual(["ImplicitInput UNDECLARED", "Secret DEPLOY"]);
        expect(t.origins(sc.id, [job("deploy").id])).toEqual(["Secret TOKEN", "Secret UNDECLARED"]);
        const implicit = t.one("ImplicitInput", "UNDECLARED").id;
        const binds = g.edges
            .filter((e) => e.rel === "FLOWS_TO" && e.to === implicit)
            .map((e) => JSON.parse(e.props!).site);
        expect(binds).toEqual([job("deploy").id]);
        // Only the identity of a secret: Secret nodes have no value.
        for (const n of t.h.all("Secret")) expect(n.value).toBeNull();
    });

    it("gives composite actions the calling step's environment and job matrix per site", () => {
        const wrapScript = t.script(t.h.out(t.one("Action", "wrap").id, "HAS_STEP")[1]);
        expect(t.origins(wrapScript.id, [a.id])).toEqual(["ContextProperty github.event.issue.title"]);
        expect(t.origins(wrapScript.id, [b.id])).toEqual(["EnvVar CALLER"]);
        const leafScript = t.script(t.h.out(t.one("Action", "leaf").id, "HAS_STEP")[0]);
        const os = t.one("MatrixVariable", "os").id;
        const p = t.path(os, leafScript.id)!;
        expect(p.edges.filter((e) => e.via === "implicit" && e.call).map((e) => g.node(e.site as string).name)).toEqual(
            ["a", "inner"]
        );
        // Inside the reusable workflow, leaf is called from a job without a matrix: no matrix binding there.
        const ref = g.edges.find(
            (e) => e.rel === "REFERS_TO" && e.key === "matrix.os" && g.node(e.from).file === LEAF
        )!.from;
        expect(t.origins(ref, [a.id, inner.id])).toEqual(["DefaultValue 1.0", "Input version"]);
        expect(t.origins(ref, [job("deploy").id, t.step("s", CALLEE).id])).toEqual(["ImplicitInput os"]);
    });

    it("stops recursion with an explicit marker and terminates", () => {
        const sc = t.script(t.h.out(job("r", ".github/workflows/recursive.yml").id, "HAS_STEP")[1]);
        const start = t.f.trace({ to: [sc.id] });
        expect(start.incomplete.map((x) => x.reason)).toEqual([
            expect.stringMatching(/^recursive invocation at Step_/),
        ]);
        expect(start.paths.map((p) => p.end.kind).sort()).toEqual(["bound", "constant", "platform"]);
        expect(t.origins(sc.id)).toEqual(["CallOutput out", "ContextProperty github.sha", "EnvVar DEPTH"]);
        // The recursive call site is flagged as such on the definition graph too.
        const self = t.step("self", ".github/actions/rec/action.yml");
        expect(JSON.parse(g.out(self.id, "CALLS_ACTION")[0].props!)).toEqual({ cyclic: true });
        // Forward from every node terminates under the default bounds.
        for (const n of g.nodes.values()) t.f.trace({ from: [n.id] });
    });

    it("keeps conditions as control dependencies, not data flow into the controlled step", () => {
        // Ends: conditions, and only the one command that interpolates `inputs.enabled || 'no'` (its Script, or, since
        // Phase 4, shell nodes inside that command's text).
        const sc = t.script(last);
        const ends = t.ends(enabled).map((id) => g.node(id));
        expect(ends.some((n) => n.type === "Condition")).toBe(true);
        for (const n of ends.filter((n) => n.type !== "Condition")) {
            expect(n.id === sc.id || n.language === "bash", n.type).toBe(true);
            expect([n.file, n.startOffset! >= sc.startOffset!, n.endOffset! <= sc.endOffset!]).toEqual([
                sc.file,
                true,
                true,
            ]);
        }
        for (const e of g.edges.filter((e) => e.rel === "FLOWS_TO")) expect(g.node(e.from).type).not.toBe("Condition");
        expect(t.path(enabled, t.decl(job("build").id, "EnvVar", "RELEASE").id)).toBeNull();
    });

    it("never claims flow through opaque commands", () => {
        for (const e of g.edges.filter((e) => e.rel === "FLOWS_TO")) {
            const [from, to] = [g.node(e.from), g.node(e.to)];
            expect(["Script", "Condition"]).not.toContain(from.type);
            // Phase 4: a process-environment entry flows only into the shell code of its own command (within that
            // command's source range), never into another step's script of the same file.
            if (from.type === "EnvironmentEntry" && from.language !== "bash") {
                const cmd = g.node(t.h.props(from).command as string);
                expect([to.language, to.file]).toEqual(["bash", from.file]);
                expect([to.startOffset! >= cmd.startOffset!, to.endOffset! <= cmd.endOffset!]).toEqual([true, true]);
            }
        }
        const value = callOut(run, "value");
        expect(t.h.props(g.node(value))).toEqual({ provider: "command", opaque: true });
        expect(g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === value)).toEqual([]);
        // Only "may write": the command, not anything it was given.
        expect(
            g.edges.filter((e) => e.rel === "WRITES" && e.to === value).map((e) => [e.from, JSON.parse(e.props!)])
        ).toEqual([[t.script(run).id, { certainty: "possible", channel: "GITHUB_OUTPUT" }]]);
        expect(t.path(version, value)).toBeNull();
        const [p] = t.f.trace({ to: [value] }).paths;
        expect(p.end.kind).toBe("opaque-command");
    });

    it("separates command-text interpolation from process-environment delivery", () => {
        const sc = t.script(run);
        const text = t.path(version, sc.id)!;
        expect(text.edges.at(-1)).toMatchObject({ channel: "command-text", kind: "interpolate" });
        const entry = t.h.out(sc.id, "DECLARES").find((n) => n.name === "VERSION")!;
        const env = t.path(version, entry.id)!;
        expect(env.edges.at(-1)).toMatchObject({ channel: "environment", via: "SCOPES" });
        expect(env.end.kind).toBe("process-environment");
        expect(t.path(entry.id, sc.id)).toBeNull();
    });

    it("keeps external actions opaque: arguments in, output identities out, nothing across", () => {
        const input = t.h.all("ExternalReference").find((n) => n.name === "in")!;
        const output = t.h.all("ExternalReference").find((n) => n.name === "out")!;
        expect(t.path(t.decl(ext.id, "Argument", "in").id, input.id)).not.toBeNull();
        expect(g.edges.filter((e) => e.rel === "FLOWS_TO" && e.from === input.id)).toEqual([]);
        expect(g.edges.filter((e) => e.rel === "FLOWS_TO" && e.to === output.id)).toEqual([]);
        expect(t.path(output.id, t.script(last).id)).not.toBeNull();
    });

    it("does not flow between unrelated jobs, through invalid references or unrelated outputs", () => {
        const other = firstScript("other");
        // `other` reads needs.deploy (not one of its needs: invalid) and needs.build.outputs.other (from step b).
        expect(t.origins(other.id)).toEqual(["Argument text", "DefaultValue > ", "IndexAccess null"]);
        expect(t.path(t.one("Output", "result", CALLEE).id, other.id)).toBeNull();
        expect(t.path(version, t.decl(job("build").id, "Output", "other").id)).toBeNull();
        // RELEASE (job build's env) reaches nothing in job `other` or `after` except through declared outputs.
        const release = t.decl(job("build").id, "EnvVar", "RELEASE").id;
        expect(t.path(release, other.id)).toBeNull();
        expect(t.path(release, firstScript("after").id)!.edges.some((e) => e.crosses === "job")).toBe(true);
    });
});

describe("data-flow graph integrity", () => {
    const sources = discover(`${FIXTURES}phase3`).map((path) => ({
        path,
        text: readFileSync(`${FIXTURES}phase3/${path}`, "utf8"),
    }));
    const { graph: g } = buildGraph(sources, "phase3");

    it("is deterministic in any file order, with no dangling edges", () => {
        expect(g.dangling()).toEqual([]);
        const sig = (x: Graph) =>
            x.edges
                .filter((e) => !e.from.startsWith("Repository_"))
                .map((e) => JSON.stringify(e))
                .sort();
        expect(sig(buildGraph([...sources].reverse(), "phase3").graph)).toEqual(sig(g));
        expect(buildGraph(sources, "phase3").graph.edges).toEqual(g.edges);
    });

    it("only connects allowed node types, with provenance on every edge", () => {
        const types = new Set<string>();
        for (const e of g.edges.filter((e) => e.rel === "FLOWS_TO")) {
            const p = JSON.parse(e.props!);
            expect(p.kind && p.certainty && p.via, JSON.stringify(e)).toBeTruthy();
            if (p.call) expect(["Step", "Job"]).toContain(g.node(p.site).type);
            types.add(`${g.node(e.from).layer}:${g.node(e.from).type} -> ${g.node(e.to).layer}:${g.node(e.to).type}`);
        }
        for (const x of types) expect(ALLOWED, x).toContain(x);
        for (const e of g.edges.filter((e) => e.rel === "READS")) {
            const p = JSON.parse(e.props!);
            // Phase 4: shell reads (by a command or process, through a bash AST access node) beside expression reads.
            if (g.node(e.from).language === "bash") {
                expect(["ShellCommand", "ShellProcess"]).toContain(g.node(e.from).type);
                expect(g.node(e.to).type).toBe("ShellVariable");
                expect(g.node(p.access)).toMatchObject({ layer: "ast", language: "bash" });
                continue;
            }
            expect(g.node(e.from).type).toBe("Expression");
            expect(g.out(p.access, "REFERS_TO").length).toBeGreaterThan(0);
        }
    });

    it("traces forward and backward consistently and reconstructs paths deterministically", () => {
        const f = FlowGraph.fromGraph(g);
        const again = FlowGraph.fromGraph(buildGraph([...sources].reverse(), "phase3").graph);
        const version = [...g.nodes.values()].find((n) => n.type === "Input" && n.name === "version")!.id;
        const fwd = f.trace({ from: [version] });
        expect(again.trace({ from: [version] })).toEqual(fwd);
        expect(fwd.paths.length).toBeGreaterThan(10);
        for (const p of fwd.paths) {
            const end = p.nodes.at(-1)!.id;
            const back = f.trace({ to: [end] });
            expect(
                back.paths.map((x) => x.nodes[0].id),
                end
            ).toContain(version);
            // The same hops either way.
            expect(f.trace({ from: [version], to: [end] }).paths[0].hops).toBe(p.hops);
        }
    });

    it("adds only new node types and keeps the source provenance of each", () => {
        const added = new Set(["ImplicitInput", "EnvironmentEntry"]);
        for (const n of g.nodes.values()) {
            if (!added.has(n.type) && !(n.type === "CallOutput" && JSON.parse(n.props!).provider === "command"))
                continue;
            const [src] = g.out(n.id, "DERIVED_FROM");
            expect(g.node(src.to).file).toBe(n.file);
        }
        const im = [...g.nodes.values()]
            .filter((n) => n.type === "ImplicitInput")
            .map((n) => `${JSON.parse(n.props!).context}.${n.name}`);
        expect(im.sort()).toEqual(["env.CALLER", "env.DEPTH", "matrix.os", "matrix.os", "secrets.UNDECLARED"].sort());
    });

    it("does not bind into another repository's definitions", () => {
        const lone = buildGraph(
            [
                {
                    path: ".github/workflows/w.yml",
                    text: "on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: ./.github/actions/wrap\n        with: { text: hi }\n",
                },
            ],
            "other"
        ).graph;
        expect(lone.edges.filter((e) => e.rel === "FLOWS_TO" && JSON.parse(e.props!).call)).toEqual([]);
        const arg = [...lone.nodes.values()].find((n) => n.type === "Argument")!;
        const [p] = FlowGraph.fromGraph(lone).trace({ from: [arg.id] }).paths;
        expect(p.end).toEqual({
            kind: "unresolved-callee",
            detail: "argument text of an invocation that binds nothing: no action.yml or action.yaml in .github/actions/wrap",
        });
    });
});

describe("program boundaries of local non-composite actions", () => {
    it("ends at the input a JavaScript action's program reads", () => {
        const { graph } = buildGraph(
            [
                {
                    path: ".github/workflows/w.yml",
                    text: "on: pull_request\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: ./.github/actions/js\n        with: { branch: '${{ github.head_ref }}' }\n",
                },
                {
                    path: ".github/actions/js/action.yml",
                    text: "name: js\ninputs:\n  branch: {}\nruns:\n  using: node24\n  main: index.js\n",
                },
            ],
            "js"
        );
        const f = FlowGraph.fromGraph(graph);
        const head = [...graph.nodes.values()].find((n) => n.type === "ContextProperty")!;
        const [p] = f.trace({ from: [head.id] }).paths;
        expect(p.nodes.map((n) => n.type).slice(-2)).toEqual(["Argument", "Input"]);
        expect(p.end).toEqual({
            kind: "action-program",
            detail: "input of a node24 action, read by its program (not analysed)",
        });
    });
});

describe("ends that are not constants", () => {
    const { graph } = buildGraph(
        [
            {
                path: ".github/workflows/w.yml",
                text: [
                    "on: push",
                    "jobs:",
                    "  j:",
                    "    runs-on: x",
                    "    steps:",
                    "      - id: js",
                    "        uses: ./.github/actions/js",
                    "      - run: echo ${{ steps.js.outputs.o }}",
                    "      - uses: actions/github-script@v7",
                    "        env: { PR: '${{ github.event.number }}' }",
                    "",
                ].join("\n"),
            },
            {
                path: ".github/actions/js/action.yml",
                text: "name: js\noutputs:\n  o: { description: x }\nruns:\n  using: node24\n  main: index.js\n",
            },
            {
                path: ".github/actions/only/action.yml",
                text: [
                    "name: only",
                    "inputs:",
                    "  v: { default: dflt }",
                    "runs:",
                    "  using: composite",
                    "  steps:",
                    "    - run: echo ${{ inputs.v }}",
                    "      shell: bash",
                    "",
                ].join("\n"),
            },
        ],
        "ends"
    );
    const f = FlowGraph.fromGraph(graph);
    const t = tools(graph);

    it("ends at a JavaScript action's program for its outputs, and at an action's process for env", () => {
        const [, run] = t.h.out(t.one("Job", "j").id, "HAS_STEP");
        const [p] = f.trace({ to: [t.script(run).id] }).paths;
        expect(p.end).toEqual({
            kind: "action-program",
            detail: "output o of a node24 action, written by its program (not analysed)",
        });
        expect(f.boundary(t.one("EnvVar", "PR").id, "forward").kind).toBe("action-environment");
    });

    it("gives an action without local callers its input defaults for an unknown caller only", () => {
        const sc = t.script(t.h.out(t.one("Action", "only").id, "HAS_STEP")[0]);
        expect(t.origins(sc.id)).toEqual(["DefaultValue dflt", "Input v"]);
        const [p] = f.trace({ to: [sc.id] }).paths.filter((x) => x.nodes[0].type === "DefaultValue");
        expect(p.edges[0]).toMatchObject({ via: "HAS_DEFAULT", unknownCaller: true, certainty: "possible" });
    });
});

describe("data-flow storage and CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "espyal-flow-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const cli = (...args: string[]) => execFileSync("npx", ["tsx", "src/cli.ts", ...args], { encoding: "utf8" });

    it("records the schema version and refuses databases of another version", async () => {
        const db = join(dir, "p3.db");
        cli("graph", "generate", `${FIXTURES}phase3`, "-o", db);
        const d = await GraphDb.open(db);
        expect(await d.query("MATCH (m:Meta {key: 'schemaVersion'}) RETURN m.value AS v")).toEqual([
            { v: String(SCHEMA_VERSION) },
        ]);
        await d.close();
        const old = join(dir, "old.db");
        const raw = new lbug.Database(old);
        const conn = new lbug.Connection(raw);
        await conn.query("CREATE NODE TABLE Meta(key STRING PRIMARY KEY, value STRING)");
        await conn.query("CREATE (:Meta {key: 'durationMs', value: '1'})");
        await conn.close();
        await raw.close();
        await expect(GraphDb.open(old)).rejects.toThrow(
            new RegExp(`schema version 1 or 2 \\(not recorded\\); this espyal reads version ${SCHEMA_VERSION}\\.`)
        );
    });

    it("traces from the database exactly as in memory, as JSON and text", () => {
        const db = join(dir, "p3.db");
        const g = generate(`${FIXTURES}phase3`).graph;
        const version = [...g.nodes.values()].find((n) => n.type === "Input" && n.name === "version")!.id;
        const json = JSON.parse(cli("graph", "flow", db, "--from", version, "--format", "json"));
        expect(json).toEqual(JSON.parse(JSON.stringify(FlowGraph.fromGraph(g).trace({ from: [version] }))));
        const text = cli("graph", "flow", db, "--to", version);
        expect(text).toMatch(/^backward to Input "version"/);
        expect(cli("graph", "stats", db)).toMatch(/data flow: \d+ FLOWS_TO, \d+ READS, \d+ WRITES/);
    });
});
