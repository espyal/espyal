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
});
