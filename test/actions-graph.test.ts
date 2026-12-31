// Phase 7 Stage 2: a summary applied at CALLS_ACTION sites. ActionModel nodes, REFERS_TO from the external ref,
// CALLS_ACTION resolution props, provenance on every summary-derived row, input -> output transfers kept apart per
// invocation site, and the traversal's ends at summarised, unsupported and unknown actions. Inline fixtures only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ACTION_MODELS } from "../src/actions/registry.js";
import { stats } from "../src/commands.js";
import { FlowGraph } from "../src/flow.js";
import { buildGraph } from "../src/generate.js";
import { GraphDb } from "../src/store.js";
import { helpers } from "./helpers.js";

const RESTORE = "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
const CHECKOUT = "actions/checkout@11d5960a326750d5838078e36cf38b85af677262";
const DOWNLOAD = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333";
const WF = ".github/workflows/w.yml";
const TEXT = [
    "on: pull_request",
    "jobs:",
    "  j:",
    "    runs-on: x",
    "    steps:",
    "      - id: a",
    `        uses: ${RESTORE}`,
    "        with:",
    "          path: node_modules",
    "          key: ${{ github.head_ref }}",
    "      - id: b",
    `        uses: ${RESTORE}`,
    "        with:",
    "          path: vendor",
    "          key: ${{ github.base_ref }}",
    "      - id: c",
    `        uses: ${RESTORE}`,
    "        with: { path: other }",
    '      - run: echo "A ${{ steps.a.outputs.cache-primary-key }}"',
    '      - run: echo "B ${{ steps.b.outputs.cache-primary-key }}"',
    '      - run: echo "C ${{ steps.c.outputs.cache-primary-key }}"',
    '      - run: echo "HIT ${{ steps.a.outputs.cache-hit }}"',
    "      - uses: actions/upload-artifact@v4",
    "        with: { name: x, path: dist }",
    "      - uses: actions/checkout@v3",
    "        with: { ref: '${{ github.sha }}' }",
    "      - uses: some/unknown@v1",
    "        with: { v: '${{ github.actor }}' }",
    "      - id: co",
    `        uses: ${CHECKOUT} # v4.4.0`,
    "        with: { ref: '${{ github.event.pull_request.head.sha }}' }",
    '      - run: echo "REF ${{ steps.co.outputs.ref }} ${{ steps.co.outputs.nope }}"',
    "      - uses: actions/checkout@0000000000000000000000000000000000000000 # v4.4.0",
    "      - id: d1",
    `        uses: ${DOWNLOAD}`,
    "        with: { name: x, path: '${{ runner.temp }}/x' }",
    "      - id: d2",
    `        uses: ${DOWNLOAD}`,
    "        with: { name: y }",
    '      - run: echo "D1 ${{ steps.d1.outputs.download-path }}"',
    '      - run: echo "D2 ${{ steps.d2.outputs.download-path }}"',
    "",
].join("\n");

const build = (text = TEXT) => {
    const sources = [{ path: WF, text }];
    const r = buildGraph(sources, "x");
    return { ...r, sources, h: helpers(r.graph, sources), f: FlowGraph.fromGraph(r.graph) };
};
const t = build();
const { graph: g, h, f } = t;
const props = (s: string | null) => (s ? JSON.parse(s) : null);
const step = (id: string) => h.all("Step").find((s) => h.code(s).includes(`id: ${id}`))!;
const callProps = (s: { id: string }) => props(g.out(s.id, "CALLS_ACTION")[0].props);
const script = (marker: string) => h.all("Script").find((s) => h.code(s).includes(`echo "${marker} `))!;
const ctx = (name: string) => h.one("ContextProperty", { name }).id;
const ref = (name: string) => h.one("ExternalReference", { name });
const member = (of: string, kind: string, name: string) =>
    h.all("ExternalReference").find((n) => n.name === name && h.props(n).of === of && h.props(n).kind === kind)!;
const origins = (to: string) =>
    f
        .trace({ to: [to] })
        .paths.map((p) => `${p.nodes[0].type} ${p.nodes[0].name}: ${p.end.kind}`)
        .sort();

describe("action summaries in the graph", () => {
    it("adds one ActionModel per applied (model, version), referred to by the external ref", () => {
        const models = h.all("ActionModel");
        expect(models.map((m) => m.name).sort()).toEqual([
            "actions/cache/restore@v6.1.0",
            "actions/checkout@v4.4.0",
            "actions/download-artifact@v8.0.2",
            "actions/upload-artifact@v4 line",
        ]);
        const restore = models.find((m) => m.name === "actions/cache/restore@v6.1.0")!;
        expect([restore.layer, restore.language, restore.file]).toEqual(["synthetic", "github-actions", null]);
        const p = h.props(restore);
        expect(p).toMatchObject({
            action: "actions/cache/restore",
            version: "v6.1.0",
            provenance: "official",
            revisions: [{ sha: RESTORE.split("@")[1], tag: "v6.1.0" }],
            tags: ["v6.1.0"],
            major: "v6",
            source: "summary",
            model: restore.id,
        });
        expect(p.sources.map((s: { id: string }) => s.id)).toContain("CA5");
        expect(p.sources.every((s: { cite: string }) => s.cite.length > 0)).toBe(true);
        // REFERS_TO from the ref's ExternalReference (shared by its three sites), never from its members.
        const into = g.edges.filter((e) => e.rel === "REFERS_TO" && e.to === restore.id);
        expect(into.map((e) => g.node(e.from).name)).toEqual([RESTORE]);
        expect(props(into[0].props)).toEqual({
            resolution: "summary",
            match: "revision",
            certainty: "definite",
            mutable: false,
            source: "summary",
            model: restore.id,
            rule: ["RV1"],
        });
        expect(h.props(ref("actions/upload-artifact@v4"))).toEqual({ kind: "action" });
        const line = g.out(ref("actions/upload-artifact@v4").id, "REFERS_TO");
        expect(props(line[0].props)).toMatchObject({ match: "major", certainty: "definite", mutable: true });
    });

    it("records the resolution on CALLS_ACTION: summary with model, version and match, or opaque", () => {
        const model = h.one("ActionModel", { name: "actions/cache/restore@v6.1.0" }).id;
        expect(callProps(step("a"))).toEqual({ resolution: "summary", model, version: "v6.1.0", match: "revision" });
        const sites = h.all("Step").filter((s) => g.out(s.id, "CALLS_ACTION").length);
        const byKey = Object.fromEntries(sites.map((s) => [g.out(s.id, "CALLS_ACTION")[0].key, callProps(s)]));
        expect(byKey["actions/checkout@v3"]).toEqual({
            resolution: "opaque",
            reason: "unsupported version: v3; verified: v4.4.0 (11d5960), v4.2.2 (11bd719), v4",
        });
        expect(byKey["some/unknown@v1"]).toEqual({ resolution: "opaque" });
        // The `# v4.4.0` comment selects nothing: an unknown commit stays opaque.
        expect(byKey["actions/checkout@0000000000000000000000000000000000000000"].reason).toMatch(
            /^unsupported version: 0{40}; /
        );
    });

    it("marks every summary-derived row with its provenance, and no native relationship", () => {
        const ids = new Set(h.all("ActionModel").map((m) => m.id));
        let rows = 0;
        for (const e of g.edges) {
            const p = props(e.props);
            if (p?.source !== "summary") continue;
            rows++;
            expect(["REFERS_TO", "FLOWS_TO", "READS", "WRITES"], e.rel).toContain(e.rel); // Stage 4: resource rows
            expect(ids.has(p.model) && Array.isArray(p.rule) && p.rule.length > 0, JSON.stringify(e)).toBe(true);
        }
        expect(rows).toBeGreaterThan(3);
        for (const m of h.all("ActionModel")) expect(h.props(m)).toMatchObject({ source: "summary", model: m.id });
        // Documented members: the input's role and the output's value semantics, with the model and rules.
        expect(h.props(member(RESTORE, "input", "key"))).toEqual({
            kind: "input",
            of: RESTORE,
            model: h.one("ActionModel", { name: "actions/cache/restore@v6.1.0" }).id,
            role: "selector",
            does: "the primary key looked up and saved under",
            rule: ["CA2", "CA6", "CA7"],
        });
        expect(h.props(member(RESTORE, "output", "cache-hit"))).toMatchObject({
            value: "platform",
            rule: ["CA3", "CA1"],
        });
        expect(h.props(member(CHECKOUT, "output", "nope"))).toMatchObject({ declared: false, value: "unknown" });
    });

    it("transfers an input to an output per site: forward and backward, two invocations kept apart", () => {
        const key = member(RESTORE, "input", "key").id;
        const out = member(RESTORE, "output", "cache-primary-key").id;
        const transfer = g.edges.filter((e) => e.rel === "FLOWS_TO" && e.from === key);
        expect(transfer.map((e) => [e.to, props(e.props)])).toEqual([
            [
                out,
                {
                    kind: "transform",
                    certainty: "definite",
                    via: "summary",
                    source: "summary",
                    model: h.one("ActionModel", { name: "actions/cache/restore@v6.1.0" }).id,
                    rule: ["CA5"],
                },
            ],
        ]);
        const [a, b] = [script("A").id, script("B").id];
        const fwd = f.trace({ from: [ctx("github.head_ref")], to: [a] }).paths;
        expect(fwd).toHaveLength(1);
        expect(fwd[0].edges.map((e) => e.call ?? e.via)).toContain("summary");
        expect(fwd[0].nodes.find((n) => n.id === out)!.context).toEqual([step("a").id]);
        // Hard negative: site a's key never reaches site b's reader, nor b's key a's reader.
        expect(f.trace({ from: [ctx("github.head_ref")], to: [b] }).paths).toEqual([]);
        expect(f.trace({ from: [ctx("github.base_ref")], to: [a] }).paths).toEqual([]);
        expect(origins(b)).toEqual(["ContextProperty github.base_ref: platform"]);
        expect(origins(a)).toEqual(["ContextProperty github.head_ref: platform"]);
        // Site c passes no key: backward, the input identity is the origin (its default, none), not a or b's key.
        expect(origins(script("C").id)).toEqual(["ExternalReference key: action-default"]);
        const [p] = f.trace({ to: [script("C").id] }).paths.filter((x) => x.end.kind === "action-default");
        expect(p.end.detail).toBe(
            `input key of ${RESTORE} (summary actions/cache/restore@v6.1.0) is not passed in this invocation: no default (empty)`
        );
        // download-artifact without path: the code's fallback (DA1), not an empty value.
        expect(origins(script("D1").id)).toEqual(["ContextProperty runner.temp: platform"]);
        const [d2] = f.trace({ to: [script("D2").id] }).paths;
        expect(d2.end).toEqual({
            kind: "action-default",
            detail: `input path of ${DOWNLOAD} (summary actions/download-artifact@v8.0.2) is not passed in this invocation: the action uses the workspace (DA1)`,
        });
    });

    it("explains ends by the summary: consumed inputs, platform outputs, possible transfers, undeclared outputs", () => {
        const path = h.all("Argument").find((n) => n.name === "path" && h.code(n).includes("dist"))!;
        const [up] = f.trace({ from: [path.id] }).paths;
        expect(up.end).toEqual({
            kind: "action-input",
            detail: "input path of actions/upload-artifact@v4 (summary actions/upload-artifact@v4 line): files to upload (globs, ! excludes) (UA1, UA2); no output carries its value",
        });
        const hit = f.trace({ to: [script("HIT").id] }).paths.find((p) => p.end.kind === "platform")!;
        expect(hit.nodes[0].id).toBe(member(RESTORE, "output", "cache-hit").id);
        expect(hit.end.detail).toMatch(/^output cache-hit of .*'true' for an exact .* \(CA3, CA1\)$/);
        // checkout's ref output is only possibly its input (CO8): both are origins.
        expect(origins(script("REF").id)).toEqual([
            "ContextProperty github.event.pull_request.head.sha: platform",
            "ExternalReference nope: action-output",
            "ExternalReference ref: action-output",
        ]);
        const fwd = f.trace({ from: [ctx("github.event.pull_request.head.sha")], to: [script("REF").id] }).paths;
        expect(fwd[0].certainty).toBe("possible");
    });

    it("keeps an unsupported version opaque, naming the verified versions, and an unknown action unchanged", () => {
        expect(g.out(ref("actions/checkout@v3").id, "REFERS_TO")).toEqual([]);
        expect(h.props(member("actions/checkout@v3", "input", "ref"))).toEqual({
            kind: "input",
            of: "actions/checkout@v3",
        });
        const [v3] = f.trace({ from: [ctx("github.sha")] }).paths;
        expect(v3.end).toEqual({
            kind: "external-input",
            detail: "input of external actions/checkout@v3 (no definition to follow; no summary for this version: unsupported version: v3; verified: v4.4.0 (11d5960), v4.2.2 (11bd719), v4)",
        });
        expect(h.props(member("some/unknown@v1", "input", "v"))).toEqual({ kind: "input", of: "some/unknown@v1" });
        const [u] = f.trace({ from: [ctx("github.actor")] }).paths;
        expect(u.end).toEqual({
            kind: "external-input",
            detail: "input of external some/unknown@v1 (no definition to follow)",
        });
    });

    it("explains every summarised member with a citation, and agrees forward with every backward path", () => {
        for (const n of h.all("ExternalReference").filter((x) => h.props(x).model))
            for (const d of ["forward", "backward"] as const)
                expect(f.boundary(n.id, d).detail, n.id).not.toMatch(/\(\)/);
        const flows = g.edges.filter((e) => e.rel === "FLOWS_TO");
        const into = new Set(flows.map((e) => e.to));
        const outOf = new Set(flows.map((e) => e.from));
        for (const n of g.nodes.values()) {
            if (!into.has(n.id) || outOf.has(n.id)) continue;
            for (const p of f.trace({ to: [n.id] }).paths)
                if (p.hops) expect(f.trace({ from: [p.nodes[0].id], to: [n.id] }).paths.length, p.nodes[0].id).toBe(1);
        }
    });

    it("is deterministic and well formed", () => {
        const again = build();
        expect([...again.graph.nodes.values()]).toEqual([...g.nodes.values()]);
        expect(again.graph.edges).toEqual(g.edges);
        expect(g.dangling()).toEqual([]);
    });
});

describe("action summaries in the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "espyal-actions-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("stores Meta.actionModels and schema version 7, and counts invocations by resolution", async () => {
        const path = join(dir, "a.db");
        await GraphDb.write(path, g, t.sources, {});
        const db = await GraphDb.open(path);
        try {
            const s = await stats(db, path);
            expect([s.meta.schemaVersion, s.meta.actionModels]).toEqual(["9", ACTION_MODELS]);
            expect(s.meta.actionModels).toContain("actions/github-script@v9.0.0");
            expect(s.actions).toEqual({
                summary: 7,
                opaque: 3,
                unsupported: 2,
                byModel: {
                    "actions/cache/restore@v6.1.0": 3,
                    "actions/checkout@v4.4.0": 1,
                    "actions/download-artifact@v8.0.2": 2,
                    "actions/upload-artifact@v4 line": 1,
                },
            });
            expect(s.flows.bySource).toMatchObject({ summary: 10 }); // Stage 4: + 7 resource content flows
            const back = await FlowGraph.fromDb(db);
            expect(
                back
                    .trace({ to: [script("C").id] })
                    .paths.map((p) => p.end.kind)
                    .sort()
            ).toEqual(["action-default"]);
        } finally {
            await db.close();
        }
    });
});
