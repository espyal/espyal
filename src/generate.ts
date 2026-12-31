// Repository -> graph: find the YAML, shell and JavaScript files, run the YAML frontend on each YAML file, the GitHub
// Actions pass over all of them, the shell frontend on each shell file and the JavaScript frontend on each JS file.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { bindScripts } from "./bash/binding.js";
import { runnerOperations } from "./bash/runner-adapter.js";
import { ingestShell, LANGUAGE as BASH, SHEBANG, SHELL_EXT, shellDiagnostic, shellFile } from "./bash/frontend.js";
import type { CommandLimits, Program, ShellAnalysis, ShellRoot } from "./bash/semantics.js";
import { Graph, locator } from "./graph.js";
import { dataflow } from "./gha/dataflow.js";
import { runnerState } from "./gha/runner/state.js";
import { githubActions, type GhaFile } from "./gha/semantics.js";
import { applySettings } from "./github/apply.js";
import type { RepositorySettings } from "./github/settings.js";
import { nodeId } from "./schema.js";
import { analyzeJavaScript, type JsAnalysis } from "./javascript/dataflow.js";
import { ingestJavaScript, isJsFile, JS_EXT, NODE_SHEBANG, type JsFileResult } from "./javascript/frontend.js";
import { nodeModels, processSummaries, type JsFileOperation } from "./javascript/node-models.js";
import { nodeResolver } from "./javascript/resolve.js";
import { bindActions } from "./javascript/binding.js";
import { jsRunnerOperations } from "./javascript/runner-adapter.js";
import { bindGithubScript, embeddedScripts } from "./javascript/github-script.js";
import { Repo } from "./tools/types.js";
import { ingestYaml } from "./yaml/frontend.js";
import { YamlView } from "./yaml/view.js";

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

/** Repository-relative POSIX paths of every YAML, shell (`*.sh`, `*.bash`) and JavaScript (`*.js`, `*.mjs`, `*.cjs`)
 * file, and of extensionless files of at most 1 MiB with a shell or node shebang, under `root`, sorted. Symlinks are
 * not followed. */
export function discover(root: string, paths = repositoryFiles(root)): string[] {
    return paths.filter((p) => {
        const name = basename(p);
        if (isYamlPath(name) || SHELL_EXT.test(name) || JS_EXT.test(name)) return true;
        if (extname(name) || lstatSync(join(root, p)).size > MAX_SHEBANG_FILE) return false;
        const text = readFileSync(join(root, p), "utf8");
        return SHEBANG.test(text) || NODE_SHEBANG.test(text);
    });
}

export type Source = { path: string; text: string };
export type Summary = { files: number; documents: number; diagnostics: number; durationMs: number };

/** Build the graph of the given sources (already read; paths repository-relative), as one repository named `name`.
 * `paths`: every file of the repository (default: the sources), which scripts may run without it being parsed.
 * `packages`: the repository's package.json files (path -> text), which decide how `.js` files are parsed.
 * `commands`: how to read a configuration file (default: the sources and packages), and the limits of configured
 * commands. `settings`: the repository's settings on GitHub, if they are known. */
export function buildGraph(
    sources: Source[],
    name: string,
    paths: string[] = sources.map((s) => s.path),
    packages: ReadonlyMap<string, string> = new Map(),
    commands: { read?: (path: string) => string | null; limits?: CommandLimits; settings?: RepositorySettings } = {}
): {
    graph: Graph;
    summary: Summary;
    shell: ShellAnalysis[];
    js: JsFileResult[];
    javascript: JsAnalysis;
    node: { programs: Map<string, Program>; operations: Map<string, JsFileOperation[]> };
    parseMs: number;
    configs: Source[]; // configuration files in the graph that are not among the sources
} {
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
    // YAML files first, then shell files (decided by extension or shebang), then JavaScript files (extension or node
    // shebang: a `.js` file is JavaScript whatever its shebang), each in the given order.
    const jsSources = sources.filter((s) => !isYamlPath(s.path) && isJsFile(s.path, s.text));
    const isJs = new Set(jsSources.map((s) => s.path));
    const shells = sources.flatMap((s) => {
        const kind = isYamlPath(s.path) || isJs.has(s.path) ? null : shellFile(s.path, s.text);
        return kind ? [{ ...s, kind }] : [];
    });
    const isShell = new Set(shells.map((s) => s.path));
    const yaml = sources.filter((s) => !isShell.has(s.path) && !isJs.has(s.path));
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
    // Before the shell analysis, so a script running `node x.js` finds x.js's File (Phase 4's repoFile reuses it).
    const js = jsSources.map((s, i) => {
        const r = ingestJavaScript(g, s, { repo, idx: yaml.length + shells.length + i, packages });
        diagnostics += r.errors.length + (r.notParsed ? 1 : 0);
        return r;
    });
    // JavaScript embedded in YAML (Phase 7: actions/github-script v9 scripts), analysed with the repository's modules.
    const embedded = embeddedScripts(g, gha);
    for (const r of embedded) diagnostics += r.errors.length + (r.notParsed ? 1 : 0);
    const parseMs = performance.now() - t0; // the frontends (parsing into AST rows); the rest is semantic passes
    // JavaScript semantics and data flow (independent of YAML and shell), with Node.js module resolution over the
    // snapshot and the Node.js API models; then each module's process summary, which the shell binds where a command
    // runs it (`node f.js`, a node-shebang file).
    const all = new Set([...paths, ...sources.map((s) => s.path)]);
    const node = nodeModels(g);
    const javascript = analyzeJavaScript(g, [...js, ...embedded], {
        resolve: nodeResolver(new Map(js.map((r) => [r.file, r.fileId])), all, packages),
        models: node.models,
    });
    const shebangs = new Set(jsSources.filter((s) => NODE_SHEBANG.test(s.text)).map((s) => s.path));
    const programs = processSummaries(g, javascript, shebangs);
    // Inline scripts and shell files are analysed together inside githubActions (pass 4c, before implicit bindings).
    const given = new Map(sources.map((s) => [s.path, s.text]));
    const known = (p: string) => given.get(p) ?? packages.get(p) ?? null;
    const configuration = new Repo(all, (p) => known(p) ?? commands.read?.(p) ?? null);
    const shell = githubActions(g, gha, {
        roots: files,
        paths: all,
        programs,
        commands: { repo: configuration, limits: commands.limits },
    });
    applySettings(g, new YamlView(g), commands.settings);
    // Files the command models put in the graph, for their source text.
    const configs = [...g.nodes.values()].flatMap((n) => {
        const text = n.type === "File" && !given.has(n.name!) ? configuration.loaded(n.name!) : null;
        return text === null ? [] : [{ path: n.name!, text }];
    });
    dataflow(g);
    bindScripts(
        g,
        shell.filter((a) => g.node(a.owner).type === "Script")
    );
    // github-script steps run their parsed script (Phase 7); then local JavaScript actions and those steps: entry
    // modules, inputs and the calling steps' environment (Phase 6, Stage 6).
    bindGithubScript(g, javascript, embedded);
    bindActions(g, javascript);
    // Last: what the runner does with the files and environment the programs use (Phase 5), Bash and JavaScript
    // operations of one step in execution order.
    const operations = node.operations(g);
    const { ops, reads } = runnerOperations(g, shell, (at) => jsRunnerOperations(g, javascript, operations, at));
    runnerState(g, ops, reads, all);
    // Embedded code's rows carried their owner's id as `file` (module-keyed state per script); they belong to the YAML
    // file that holds them.
    const owners = new Map(embedded.map((r) => [r.file, r.embedded!.path]));
    for (const n of g.nodes.values()) if (n.file !== null && owners.has(n.file)) n.file = owners.get(n.file)!;
    const dangling = g.dangling();
    if (dangling.length)
        throw new Error(`espyal: ${dangling.length} dangling relationship(s), first ${JSON.stringify(dangling[0])}`);
    const durationMs = performance.now() - t0;
    return {
        graph: g,
        summary: { files: sources.length, documents, diagnostics, durationMs },
        shell,
        js,
        javascript,
        node: { programs, operations },
        parseMs,
        configs,
    };
}

/** Limits of configured commands, and the repository's settings on GitHub (`fetchSettings`), if they are known. */
export type GenerateOptions = CommandLimits & { settings?: RepositorySettings };

/** Read and build every YAML, shell and JavaScript file of the repository at `root`, and the configuration files its
 * commands reach. */
export function generate(root: string, options: GenerateOptions = {}) {
    const abs = resolve(root);
    const paths = repositoryFiles(abs);
    const sources = discover(abs, paths).map((path) => ({ path, text: readFileSync(join(abs, path), "utf8") }));
    // Only package.json files in the snapshot (not under node_modules, not symlinks): `.js` module systems.
    const packages = new Map(
        paths.filter((p) => basename(p) === "package.json").map((p) => [p, readFileSync(join(abs, p), "utf8")])
    );
    const read = (path: string) => readFileSync(join(abs, path), "utf8");
    const r = buildGraph(sources, basename(abs), paths, packages, {
        read,
        limits: options,
        settings: options.settings,
    });
    return { ...r, sources: [...sources, ...r.configs] };
}
