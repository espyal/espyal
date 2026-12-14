// Graphs for every benchmark variant of the ci-sast-pilot corpus (read-only; nothing is executed). Skipped when the
// corpus is not next to this repository. Each `<case>/{vulnerable,patched}` directory is its own repository root.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generate } from "../src/generate.js";

const PILOT = process.env.ESPYAL_PILOT ?? new URL("../../ci-sast-pilot/benchmarks", import.meta.url).pathname;
export const variants = (root = PILOT) =>
    ["synthetic", "historical", "held-out"].flatMap((set) =>
        existsSync(join(root, set))
            ? readdirSync(join(root, set))
                  .sort()
                  .flatMap((c) => ["vulnerable", "patched"].map((v) => join(root, set, c, v)))
                  .filter((d) => existsSync(d))
            : []
    );

describe.skipIf(!existsSync(PILOT))("ci-sast-pilot corpus", () => {
    const dirs = variants();

    it("builds a well-formed, deterministic graph for every variant", () => {
        expect(dirs.length).toBeGreaterThan(100);
        let workflows = 0;
        for (const d of dirs) {
            const a = generate(d).graph;
            const b = generate(d).graph;
            expect(a.dangling(), d).toEqual([]);
            expect([...b.nodes.keys()], d).toEqual([...a.nodes.keys()]);
            expect(b.edges, d).toEqual(a.edges);
            for (const n of a.nodes.values()) {
                if (n.layer === "semantic") expect(a.out(n.id, "DERIVED_FROM"), `${d} ${n.id}`).toHaveLength(1);
                if (n.type === "Workflow") workflows++;
            }
        }
        expect(workflows).toBeGreaterThan(dirs.length - 10);
    });

    it("parses every expression and gives every expression reference a target", () => {
        let expressions = 0;
        for (const d of dirs) {
            const g = generate(d).graph;
            const referenced = new Set(g.edges.filter((e) => e.rel === "REFERS_TO").map((e) => e.from));
            for (const n of g.nodes.values()) {
                if (n.type === "Expression") {
                    expressions++;
                    // Parsed (one AST root) or reported (an error and a diagnostic): never silently dropped.
                    const parsed = g.out(n.id, "CONTAINS").length === 1;
                    expect(parsed || JSON.parse(n.props!).error !== undefined, `${d} ${n.id}`).toBe(true);
                }
                if (n.language === "github-actions-expression" && n.type === "ContextAccess") {
                    // The outermost access node of each chain carries the REFERS_TO edges.
                    let x = n.id;
                    for (;;) {
                        const up = g.edges.find((e) => e.rel === "SON" && e.to === x && e.key === "expr");
                        if (!up || g.node(up.from).type !== "IndexAccess") break;
                        x = up.from;
                    }
                    expect(referenced.has(x), `${d} ${n.id}`).toBe(true);
                }
            }
        }
        expect(expressions).toBeGreaterThan(500);
    });
});
