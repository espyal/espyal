import { describe, expect, it } from "vitest";
import { repo, single } from "./helpers.js";

describe("GitHub Actions semantic layer", () => {
    const { graph: g, h } = repo();
    const wf = (name: string) => h.one("Workflow", { name });
    const ci = wf("CI");
    const job = (name: string, file = ".github/workflows/ci.yml") => h.one("Job", { name, file });
    const names = (ns: { name: string | null }[]) => ns.map((n) => n.name);

    it("recognises workflows, their triggers and jobs in order", () => {
        expect(
            h
                .all("Workflow")
                .map((w) => w.file)
                .sort()
        ).toEqual([".github/workflows/anchors.yml", ".github/workflows/ci.yml", ".github/workflows/reusable.yml"]);
        expect(names(h.out(ci.id, "HAS_TRIGGER"))).toEqual(["push", "pull_request_target", "workflow_dispatch"]);
        expect(names(h.out(wf(".github/workflows/anchors.yml").id, "HAS_TRIGGER"))).toEqual(["push", "pull_request"]);
        expect(names(h.out(ci.id, "HAS_JOB"))).toEqual(["build", "test", "call", "remote"]);
        expect(g.out(ci.id, "HAS_JOB").map((e) => e.idx)).toEqual([0, 1, 2, 3]);
    });

    it("keeps every semantic node connected to its source", () => {
        for (const n of g.nodes.values()) {
            if (n.layer !== "semantic") continue;
            const [src] = h.out(n.id, "DERIVED_FROM");
            expect(src?.layer, `${n.type} ${n.id}`).toBe("ast");
            expect(n.file).toBe(src.file);
            if (n.type !== "Expression") expect([n.startOffset, n.endOffset]).toEqual([src.startOffset, src.endOffset]);
        }
        expect(h.code(job("build")).startsWith("build:")).toBe(true);
    });

    it("orders steps and links job dependencies, including unresolved ones", () => {
        const steps = h.out(job("build").id, "HAS_STEP");
        expect(steps.map((s) => h.props(s).index)).toEqual([0, 1, 2, 3, 4]);
        for (let i = 0; i < steps.length - 1; i++) expect(h.out(steps[i].id, "PRECEDES")).toEqual([steps[i + 1]]);
        expect(h.out(steps.at(-1)!.id, "PRECEDES")).toEqual([]);
        expect(names(h.out(job("test").id, "DEPENDS_ON"))).toEqual(["build"]);
        const deps = h.out(job("call").id, "DEPENDS_ON");
        expect(deps.map((d) => d.type)).toEqual(["Job", "Job", "UnresolvedReference"]);
        expect(h.props(deps[2])).toMatchObject({ kind: "job" });
        expect(deps[2].name).toBe("nope");
    });

    it("scopes env declarations with step > job > workflow shadowing", () => {
        const decl = (owner: string, name: string) => h.out(owner, "DECLARES").find((n) => n.name === name)!;
        const build = job("build");
        const ver = h.one("Step", { name: "ver" });
        const scoped = (target: string) =>
            g.edges
                .filter((e) => e.rel === "SCOPES" && e.to === target)
                .map((e) => g.node(e.from))
                .filter((n) => n.type === "EnvVar");
        const inStep = scoped(ver.id);
        expect(inStep.map((n) => n.name).sort()).toEqual(["GLOBAL", "SHARED", "TITLE"]);
        expect(inStep.find((n) => n.name === "SHARED")!.id).toBe(decl(ver.id, "SHARED").id);
        const inJob = scoped(build.id);
        expect(inJob.find((n) => n.name === "SHARED")!.id).toBe(decl(build.id, "SHARED").id);
        expect(inJob.find((n) => n.name === "GLOBAL")!.id).toBe(decl(ci.id, "GLOBAL").id);
        // A sibling step sees the job's value.
        const checkout = h.out(build.id, "HAS_STEP")[0];
        expect(scoped(checkout.id).find((n) => n.name === "SHARED")!.id).toBe(decl(build.id, "SHARED").id);
    });

    it("declares inputs, secrets and outputs", () => {
        const dispatch = h.out(ci.id, "HAS_TRIGGER").find((t) => t.name === "workflow_dispatch")!;
        expect(h.out(dispatch.id, "DECLARES").map((n) => [n.type, n.name])).toEqual([["Input", "level"]]);
        const call = h.one("Trigger", { name: "workflow_call" });
        expect(h.out(call.id, "DECLARES").map((n) => [n.type, n.name, h.props(n).kind ?? null])).toEqual([
            ["Input", "level", "input"],
            ["Input", "token", "secret"],
            ["Output", "result", null],
        ]);
        expect(names(h.out(job("build").id, "DECLARES").filter((n) => n.type === "Output"))).toEqual(["version"]);
        const action = h.one("Action");
        expect(h.out(action.id, "DECLARES").map((n) => [n.type, n.name])).toEqual([
            ["Input", "token"],
            ["Output", "cache-hit"],
        ]);
    });

    it("records permissions and which jobs they apply to", () => {
        const wfPerm = h.out(ci.id, "HAS_PERMISSION");
        expect(wfPerm.map((p) => [p.name, p.value])).toEqual([["contents", "read"]]);
        expect(h.out(job("build").id, "HAS_PERMISSION").map((p) => [p.name, p.value])).toEqual([["*", "write-all"]]);
        const appliesTo = names(h.out(wfPerm[0].id, "SCOPES"));
        expect(appliesTo).toEqual(["test", "call", "remote"]);
        const none = h.out(wf(".github/workflows/reusable.yml").id, "HAS_PERMISSION");
        expect(none.map((p) => [p.name, p.value])).toEqual([["*", "none"]]);
    });

    it("keeps conditions as opaque source-backed text", () => {
        const c = h.out(h.one("Step", { name: "ver" }).id, "HAS_CONDITION");
        expect(c.map((n) => n.value)).toEqual(["github.event_name == 'push'"]);
        expect(h.out(job("test").id, "HAS_CONDITION")[0].value).toBe("${{ success() }}");
    });

    it("resolves local actions and reusable workflows; keeps external and unresolved references explicit", () => {
        const action = h.one("Action");
        const calls = (from: string) => g.out(from, "CALLS_ACTION").map((e) => [e.key, g.node(e.to).type]);
        const build = h.out(job("build").id, "HAS_STEP");
        expect(build.flatMap((s) => calls(s.id))).toEqual([
            ["actions/checkout@v4", "ExternalReference"],
            ["./.github/actions/setup", "Action"],
            ["docker://alpine:3.20", "ExternalReference"],
            ["./missing/action", "UnresolvedReference"],
        ]);
        expect(h.out(build[1].id, "CALLS_ACTION")).toEqual([action]);
        const missing = h.out(build[4].id, "CALLS_ACTION")[0];
        expect(h.props(missing)).toMatchObject({
            kind: "action",
            reason: "no action.yml or action.yaml in missing/action",
        });
        expect(h.code(missing)).toBe("./missing/action");
        expect(h.out(job("call").id, "CALLS_WORKFLOW")).toEqual([wf(".github/workflows/reusable.yml")]);
        const remote = h.out(job("remote").id, "CALLS_WORKFLOW")[0];
        expect(remote).toMatchObject({
            type: "ExternalReference",
            name: "octo/shared/.github/workflows/build.yml@v1",
            file: null,
        });
        expect(h.props(remote).kind).toBe("workflow");
    });

    it("keeps definitions separate from invocation sites", () => {
        // Two steps invoke the local action: one definition, two distinct sites with their own source.
        const action = h.one("Action");
        const sites = h.into(action.id, "CALLS_ACTION");
        expect(sites).toHaveLength(2);
        expect(new Set(sites.map((s) => s.id)).size).toBe(2);
        expect(sites.map((s) => h.code(s)).every((c) => c.includes("uses: ./.github/actions/setup"))).toBe(true);
        // One shared ExternalReference for actions/checkout@v4 across workflows, invoked from three sites.
        const checkout = h.one("ExternalReference", { name: "actions/checkout@v4" });
        expect(h.into(checkout.id, "CALLS_ACTION")).toHaveLength(3);
    });

    it("gives steps reached through a YAML alias their own nodes per job", () => {
        const a = job("a", ".github/workflows/anchors.yml");
        const b = job("b", ".github/workflows/anchors.yml");
        const sa = h.out(a.id, "HAS_STEP");
        const sb = h.out(b.id, "HAS_STEP");
        expect(sa).toHaveLength(2);
        expect(sb).toHaveLength(2);
        expect(sa.map((s) => s.id).some((id) => sb.some((t) => t.id === id))).toBe(false);
        // Both derive from the same anchored AST nodes.
        expect(sa.map((s) => h.out(s.id, "DERIVED_FROM")[0].id)).toEqual(
            sb.map((s) => h.out(s.id, "DERIVED_FROM")[0].id)
        );
    });

    it("represents run scripts as opaque Script nodes", () => {
        const scripts = h.out(h.one("Step", { name: "ver" }).id, "EXECUTES");
        expect(scripts).toHaveLength(1);
        expect(h.code(scripts[0])).toBe(
            '|\n          echo "title=$TITLE"\n          echo "version=1.0" >> "$GITHUB_OUTPUT"\n'
        );
        const bash = h.all("Script").find((s) => h.code(s) === "npm test")!;
        expect(h.props(bash).shell).toBe("bash");
    });

    it("finds ${{ }} expressions at exact offsets, without evaluating them", () => {
        const exprs = h.all("Expression", { file: ".github/workflows/ci.yml" });
        expect(exprs.map((e) => e.value)).toEqual(
            expect.arrayContaining([
                "steps.ver.outputs.version",
                "secrets.GITHUB_TOKEN",
                "github.event.pull_request.title",
                "success()",
            ])
        );
        for (const e of h.all("Expression")) expect(h.code(e)).toBe(h.props(e).raw);
        const inRun = h
            .all("Expression", { file: ".github/workflows/reusable.yml" })
            .find((e) => e.value === "inputs.level")!;
        expect(h.out(inRun.id, "DERIVED_FROM")[0].type).toBe("Scalar");
    });

    it("runs composite action steps and resolves their uses", () => {
        const action = h.one("Action");
        expect(h.props(action).using).toBe("composite");
        const steps = h.out(action.id, "HAS_STEP");
        expect(steps.map((s) => h.props(s).kind)).toEqual(["run", "action"]);
        expect(h.out(steps[1].id, "CALLS_ACTION")[0].name).toBe("actions/cache@v4");
    });

    it("skips semantics for a workflow with YAML errors and says so", () => {
        const skipped = h.all("Diagnostic", { file: ".github/workflows/broken.yml" }).map((d) => [d.language, d.name]);
        expect(skipped).toEqual([
            ["yaml", "DUPLICATE_KEY"],
            ["github-actions", "SEMANTIC_SKIPPED"],
        ]);
        expect(h.all("Job", { file: ".github/workflows/broken.yml" })).toEqual([]);
    });

    it("handles scalar and list forms, dynamic and malformed uses", () => {
        const { h: s } = single(
            "on: push\npermissions: read-all\njobs:\n  j:\n    needs: [a]\n    steps:\n      - uses: ${{ matrix.a }}\n      - uses: notaref\n      - uses: ./../outside\n  a:\n    steps: []\n",
            ".github/workflows/w.yml"
        );
        expect(s.all("Trigger").map((t) => t.name)).toEqual(["push"]);
        expect(s.all("Permission").map((p) => [p.name, p.value])).toEqual([["*", "read-all"]]);
        expect(s.all("UnresolvedReference").map((u) => s.props(u).reason)).toEqual([
            "dynamic (expression in uses)",
            "not a recognised uses reference",
            "path leaves the repository",
        ]);
        expect(s.out(s.one("Job", { name: "j" }).id, "DEPENDS_ON").map((n) => n.name)).toEqual(["a"]);
    });

    it("does not collide when one owner reaches the same anchored node twice", () => {
        const { graph, h: s } = single(
            "on: [&t push, *t]\njobs:\n  j:\n    needs: [&n x, *n]\n    steps:\n      - &s\n        run: a\n      - *s\n" +
                "  k:\n    steps: []\non2: &io\n  i: {}\n",
            ".github/workflows/w.yml"
        );
        expect(s.all("Trigger").map((t) => t.name)).toEqual(["push", "push"]);
        expect(s.all("Step")).toHaveLength(2);
        expect(s.all("Script")).toHaveLength(2);
        expect(s.out(s.one("Job", { name: "j" }).id, "DEPENDS_ON").map((n) => n.type)).toEqual([
            "UnresolvedReference",
            "UnresolvedReference",
        ]);
        expect(graph.dangling()).toEqual([]);
        const call = single(
            "on:\n  workflow_call:\n    inputs: &io\n      a: {}\n    secrets: *io\njobs: {}\n",
            ".github/workflows/c.yml"
        ).h;
        expect(call.all("Input").map((n) => [n.name, call.props(n).kind])).toEqual([
            ["a", "input"],
            ["a", "secret"],
        ]);
    });

    it("leaves non-workflow YAML as structure only", () => {
        expect(h.all("Workflow", { file: "config/multi.yaml" })).toEqual([]);
        expect(single("on: push\njobs: {}\n", "ci/not-a-workflow.yml").h.all("Workflow")).toEqual([]);
    });
});
