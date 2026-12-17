// Repository -> graph: find the YAML and shell files, run the YAML frontend on each YAML file, the GitHub Actions pass
// over all of them, and the shell frontend on each shell file.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { bindScripts } from "./bash/binding.js";
import { runnerOperations } from "./bash/runner-adapter.js";
import { ingestShell, LANGUAGE as BASH, SHEBANG, SHELL_EXT, shellDiagnostic, shellFile } from "./bash/frontend.js";
import type { ShellAnalysis, ShellRoot } from "./bash/semantics.js";
import { Graph, locator } from "./graph.js";
import { dataflow } from "./gha/dataflow.js";
import { runnerState } from "./gha/runner/state.js";
import { githubActions, type GhaFile } from "./gha/semantics.js";
import { nodeId } from "./schema.js";
import { ingestYaml } from "./yaml/frontend.js";

const SKIP_DIRS = new Set([".git", "node_modules"]);
export const isYamlPath = (p: string) => /\.ya?ml$/i.test(p);

const MAX_SHEBANG_FILE = 2 ** 20;

/** Repository-relative POSIX paths of every regular file under `root` (symlinks not followed; .git and node_modules
 * skipped), sorted. Paths only: nothing is read. */
export function repositoryFiles(root: string): string[] {
    const out: string[] = [];
    const walk = (rel: string) => {
        for (const name of readdirSync(join(root, rel)).sort()) {
            const p = rel ? `${rel}/${name}` : name;
            const st = lstatSync(join(root, p));
            if (st.isDirectory() && !SKIP_DIRS.has(name)) walk(p);
            else if (st.isFile()) out.push(p);
        }
    };
    walk("");
    return out.sort();
}

/** Repository-relative POSIX paths of every YAML and shell file (`*.sh`, `*.bash`, or extensionless, at most 1 MiB,
 * with a shell shebang) under `root`, sorted. Symlinks are not followed. */
export function discover(root: string, paths = repositoryFiles(root)): string[] {
    return paths.filter((p) => {
        const name = basename(p);
        if (isYamlPath(name) || SHELL_EXT.test(name)) return true;
        return (
            !extname(name) &&
            lstatSync(join(root, p)).size <= MAX_SHEBANG_FILE &&
            SHEBANG.test(readFileSync(join(root, p), "utf8"))
        );
    });
}

export type Source = { path: string; text: string };
export type Summary = { files: number; documents: number; diagnostics: number; durationMs: number };

/** Build the graph of the given sources (already read; paths repository-relative), as one repository named `name`.
 * `paths`: every file of the repository (default: the sources), which scripts may run without it being parsed. */
export function buildGraph(
    sources: Source[],
    name: string,
    paths: string[] = sources.map((s) => s.path)
): { graph: Graph; summary: Summary; shell: ShellAnalysis[] } {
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
    const files: ShellRoot[] = [];
    let documents = 0;
    let diagnostics = 0;
    // YAML files first, then shell files (decided by extension or shebang), each in the given order.
    const shells = sources.flatMap((s) => {
        const kind = isYamlPath(s.path) ? null : shellFile(s.path, s.text);
        return kind ? [{ ...s, kind }] : [];
    });
    const isShell = new Set(shells.map((s) => s.path));
    const yaml = sources.filter((s) => !isShell.has(s.path));
    yaml.forEach((s, i) => {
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
    shells.forEach((s, i) => {
        const loc = locator(s.text);
        const fileId = g.addNode({
            id: nodeId("File", s.path),
            layer: "repository",
            language: BASH,
            type: "File",
            file: s.path,
            loc: loc(0, s.text.length),
            name: s.path,
            props: { dialect: s.kind.dialect, dialectFrom: s.kind.dialectFrom, shell: s.kind.shell },
        });
        g.addEdge("CONTAINS", repo, fileId, { idx: yaml.length + i });
        if (!s.kind.dialect) {
            diagnostics++;
            return shellDiagnostic(
                g,
                s.path,
                s.path,
                loc(0, (s.text + "\n").indexOf("\n")),
                "SHELL_UNSUPPORTED",
                `Shell file not parsed: ${s.kind.shell} is not bash or POSIX sh`,
                "info"
            );
        }
        const map = (a: number, b: number) => ({ loc: loc(a, b), precision: "exact" as const });
        const r = ingestShell(g, {
            file: s.path,
            text: s.text,
            dialect: s.kind.dialect,
            rootKey: s.path,
            owner: fileId,
            map,
        });
        if (r.error) diagnostics++;
        else files.push({ owner: fileId, file: s.path, result: r });
    });
    // Inline scripts and shell files are analysed together inside githubActions (pass 4c, before implicit bindings).
    const all = new Set([...paths, ...sources.map((s) => s.path)]);
    const shell = githubActions(g, gha, { roots: files, paths: all });
    dataflow(g);
    bindScripts(
        g,
        shell.filter((a) => g.node(a.owner).type === "Script")
    );
    // Last: what the runner does with the files and environment the programs use (Phase 5).
    const { ops, reads } = runnerOperations(g, shell);
    runnerState(g, ops, reads, all);
    const dangling = g.dangling();
    if (dangling.length)
        throw new Error(`espyal: ${dangling.length} dangling relationship(s), first ${JSON.stringify(dangling[0])}`);
    const durationMs = performance.now() - t0;
    return { graph: g, summary: { files: sources.length, documents, diagnostics, durationMs }, shell };
}

/** Read and build every YAML and shell file of the repository at `root`. */
export function generate(root: string) {
    const abs = resolve(root);
    const paths = repositoryFiles(abs);
    const sources = discover(abs, paths).map((path) => ({ path, text: readFileSync(join(abs, path), "utf8") }));
    return { sources, ...buildGraph(sources, basename(abs), paths) };
}
