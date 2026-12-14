// Repository -> graph: find the YAML files, run the YAML frontend on each, then the GitHub Actions pass over all of them.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Graph, locator } from "./graph.js";
import { dataflow } from "./gha/dataflow.js";
import { githubActions, type GhaFile } from "./gha/semantics.js";
import { nodeId } from "./schema.js";
import { ingestYaml } from "./yaml/frontend.js";

const SKIP_DIRS = new Set([".git", "node_modules"]);
export const isYamlPath = (p: string) => /\.ya?ml$/i.test(p);

/** Repository-relative POSIX paths of every YAML file under `root`, sorted. Symlinks are not followed. */
export function discover(root: string): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
        for (const name of readdirSync(join(root, rel)).sort()) {
            const p = rel ? `${rel}/${name}` : name;
            const st = lstatSync(join(root, p));
            if (st.isDirectory() && !SKIP_DIRS.has(name)) walk(p);
            else if (st.isFile() && isYamlPath(name)) out.push(p);
        }
    };
    walk("");
    return out.sort();
}

export type Source = { path: string; text: string };
export type Summary = { files: number; documents: number; diagnostics: number; durationMs: number };

/** Build the graph of the given sources (already read; paths repository-relative), as one repository named `name`. */
export function buildGraph(sources: Source[], name: string): { graph: Graph; summary: Summary } {
    const t0 = performance.now();
    const g = new Graph();
    const repo = g.addNode({
        id: nodeId("Repository", "repository"),
        layer: "repository",
        language: null,
        type: "Repository",
        file: null,
        name,
    });
    const gha: GhaFile[] = [];
    let documents = 0;
    let diagnostics = 0;
    sources.forEach((s, i) => {
        const fileId = g.addNode({
            id: nodeId("File", s.path),
            layer: "repository",
            language: "yaml",
            type: "File",
            file: s.path,
            loc: locator(s.text)(0, s.text.length),
            name: s.path,
        });
        g.addEdge("CONTAINS", repo, fileId, { idx: i });
        const r = ingestYaml(g, fileId, s.path, s.text);
        documents += r.documents.length;
        diagnostics += r.diagnostics;
        gha.push({ ...s, ...r });
    });
    githubActions(g, gha);
    dataflow(g);
    const dangling = g.dangling();
    if (dangling.length)
        throw new Error(`espyal: ${dangling.length} dangling relationship(s), first ${JSON.stringify(dangling[0])}`);
    return { graph: g, summary: { files: sources.length, documents, diagnostics, durationMs: performance.now() - t0 } };
}

/** Read and build every YAML file of the repository at `root`. */
export function generate(root: string) {
    const abs = resolve(root);
    const sources = discover(abs).map((path) => ({ path, text: readFileSync(join(abs, path), "utf8") }));
    return { sources, ...buildGraph(sources, basename(abs)) };
}
