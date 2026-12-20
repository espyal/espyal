// Phase 6, Stage 5: Node.js API models (process argv / env / streams / cwd, fs, child_process, os), the per-module file
// operation records for the runner layer, process summaries over local imports, and Node.js module resolution over the
// repository snapshot. Exact paths through the context-sensitive trace and hard negatives. Inline sources and the
// inert fixtures under test/fixtures/phase6-node (parsed, never executed).
import { describe, expect, it } from "vitest";
import type { FlowPath } from "../src/flow.js";
import { nodeResolver } from "../src/javascript/resolve.js";
import { FIXTURES } from "./helpers.js";
import { invariants, js } from "./js-tools.js";

type T = ReturnType<typeof js>;
const PROCESS = new Set(["ProcessArgument", "EnvironmentEntry", "StandardStream"]);
/** Labels: process nodes by name (they derive from the whole Program), the rest as js-tools labels. */
const steps = (t: T, p: FlowPath | null) =>
    p && p.nodes.map((n) => (PROCESS.has(n.type) ? `${n.type}(${n.name})` : t.label(n.id)));
const proc = (t: T, type: string, name: string, file = "a.js") =>
    t.h.one(type, { name, file, language: "javascript" }).id;
const opaque = (t: T, callee: string) => t.h.one("OpaqueCall", { name: callee }).id;
const decl = (t: T, code: string) => t.ast("VariableDeclarator", code);
const origins = (t: T, id: string) =>
    t.f
        .trace({ to: [id] })
        .paths.map(
            (p) =>
                `${p.end.kind} ${PROCESS.has(p.nodes[0].type) ? `${p.nodes[0].type}(${p.nodes[0].name})` : t.label(p.nodes[0].id)}`
        )
        .sort();

describe("node models: process.argv", () => {
    const t = js(
        [
            "const [a, b] = process.argv.slice(2);",
            "const c = process.argv[4];",
            "const [, , d] = process.argv;",
            "const rest = process.argv.slice(3);",
            "const all = process.argv;",
            "use(rest[0], all[5], process.argv.length, process.argv.join(' '));",
            "",
        ].join("\n")
    );
    it("gives each read its argv index (slice offsets and destructuring included)", () => {
        expect(steps(t, t.path(proc(t, "ProcessArgument", "argv[2]"), t.ast("Identifier", "a")))).toEqual([
            "ProcessArgument(argv[2])",
            "Identifier(a)",
        ]);
        expect(steps(t, t.path(proc(t, "ProcessArgument", "argv[3]"), t.ast("Identifier", "b")))).toEqual([
            "ProcessArgument(argv[3])",
            "Identifier(b)",
        ]);
        expect(t.kinds(t.path(proc(t, "ProcessArgument", "argv[4]"), decl(t, "c = process.argv[4]")))).toEqual([
            "value/ARGV",
            "value/DECLARE",
        ]);
        expect(t.path(proc(t, "ProcessArgument", "argv[2]"), t.ast("Identifier", "d"))).not.toBeNull();
        // rest = argv.slice(3): rest[0] is argv[3]; all = argv: all[5] is argv[5].
        const use = opaque(t, "use");
        expect(steps(t, t.path(proc(t, "ProcessArgument", "argv[5]"), use))).toEqual([
            "ProcessArgument(argv[5])",
            "MemberExpression(all[5])",
            "OpaqueCall(use(rest[0], all[5], process.argv.length, process.argv.join(' ')))",
        ]);
        expect(t.path(proc(t, "ProcessArgument", "argv[3]"), t.ast("MemberExpression", "rest[0]"))).not.toBeNull();
        // Hard negatives: an index never reaches another index's read.
        expect(t.path(proc(t, "ProcessArgument", "argv[2]"), t.ast("Identifier", "b"))).toBeNull();
        expect(t.path(proc(t, "ProcessArgument", "argv[3]"), t.ast("MemberExpression", "all[5]"))).toBeNull();
        // The whole array: its length (size) and a method's result (transform).
        expect(
            t.kinds(t.path(proc(t, "ProcessArgument", "argv"), t.ast("MemberExpression", "process.argv.length")))
        ).toEqual(["size/ARGV"]);
        expect(
            t.kinds(t.path(proc(t, "ProcessArgument", "argv"), t.ast("CallExpression", "process.argv.join(' ')")))
        ).toEqual(["value/ARGV", "transform/RECEIVER"]);
        expect(
            t.h
                .all("ProcessArgument")
                .map((n) => n.name)
                .sort()
        ).toEqual(["argv", "argv[2]", "argv[3]", "argv[4]", "argv[5]"]);
        expect(origins(t, t.ast("Identifier", "a"))).toEqual(["caller ProcessArgument(argv[2])"]);
        invariants(t.graph);
    });
});

describe("node models: process.env", () => {
    const t = js(
        [
            "const x = process.env.X;",
            'const y = process.env["Y"];',
            "const { Z } = process.env;",
            "const k = process.env[key];",
            "use(x, y, Z, k);",
            "",
        ].join("\n")
    );
    it("reads static names from the module's EnvironmentEntry, computed ones from the whole environment", () => {
        expect(t.kinds(t.path(proc(t, "EnvironmentEntry", "X"), decl(t, "x = process.env.X")))).toEqual([
            "value/ENV",
            "value/DECLARE",
        ]);
        expect(t.kinds(t.path(proc(t, "EnvironmentEntry", "Y"), decl(t, 'y = process.env["Y"]')))).toEqual([
            "value/ENV",
            "value/DECLARE",
        ]);
        expect(steps(t, t.path(proc(t, "EnvironmentEntry", "Z"), t.ast("Identifier", "Z", 1)))).toEqual([
            "EnvironmentEntry(Z)",
            "Identifier(Z)",
        ]);
        expect(origins(t, decl(t, "k = process.env[key]"))).toEqual([
            "dynamic EnvironmentEntry(@)",
            "unresolved UnresolvedReference(key)",
        ]);
        expect(t.f.boundary(proc(t, "EnvironmentEntry", "X"), "backward")).toEqual({
            kind: "caller",
            detail: "X: inherited environment of the process running a.js, not bound by an analysed invocation",
        });
        // Hard negative: one name never reaches another's read.
        expect(t.path(proc(t, "EnvironmentEntry", "X"), decl(t, 'y = process.env["Y"]'))).toBeNull();
        invariants(t.graph);
    });

    it("does not model a shadowed `process` or `fs` (hard negative)", () => {
        const s = js(
            [
                'const fs = require("fs");',
                "function f(process, fs) { return [process.env.SHADOW, fs.readFileSync('p'), process.argv[2]]; }",
                "const g = (console) => console.log('x');",
                "",
            ].join("\n")
        );
        expect(s.h.all("EnvironmentEntry")).toEqual([]);
        expect(s.h.all("ProcessArgument")).toEqual([]);
        expect(s.h.all("FileRead")).toEqual([]);
        expect(s.h.all("StandardStream")).toEqual([]);
        invariants(s.graph);
    });
});

describe("node models: standard streams, cwd, os, child processes", () => {
    it("writes console and process.stdout / stderr into the module's streams, reads stdin", () => {
        const t = js(
            [
                'const fs = require("fs");',
                "const input = fs.readFileSync(0, 'utf8');",
                "console.log(input);",
                "console.error('e', input);",
                "process.stdout.write(input);",
                "process.stdin.on('data', (chunk) => console.info(chunk));",
                "",
            ].join("\n")
        );
        const stdin = proc(t, "StandardStream", "stdin");
        const stdout = proc(t, "StandardStream", "stdout");
        expect(steps(t, t.path(stdin, stdout))).toEqual([
            "StandardStream(stdin)",
            "CallExpression(fs.readFileSync(0, 'utf8'))",
            "VariableDeclarator(input = fs.readFileSync(0, 'utf8'))",
            "Identifier(input)",
            "StandardStream(stdout)",
        ]);
        expect(t.kinds(t.path(stdin, proc(t, "StandardStream", "stderr")))).toEqual([
            "value/STDIN",
            "value/DECLARE",
            "value/REACHES",
            "interpolate/STDOUT",
        ]);
        expect(t.rel("FLOWS_TO", { to: stdout }).map((e) => e.split(" -> ")[0])).toEqual([
            "Identifier(input)",
            "Identifier(input)",
            "Identifier(chunk)",
        ]);
        // The data callback's parameter receives the stream (through the on() call's site).
        expect(t.kinds(t.path(stdin, t.ast("Identifier", "chunk", 1)))).toEqual([
            "value/STDIN",
            "value/STDIN/enter",
            "value/REACHES",
        ]);
        expect(t.f.boundary(stdout, "forward").kind).toBe("log");
        invariants(t.graph);
    });

    it("gives process.cwd(), os and child process results no inflow, each explained", () => {
        const t = js(
            [
                'const os = require("node:os");',
                'const { execSync, exec } = require("child_process");',
                'const exec2 = require("@actions/exec");',
                "const dir = process.cwd();",
                "const home = os.homedir();",
                "const cmd = process.argv[2];",
                "const out = execSync(cmd, { env: { K: process.env.K }, cwd: dir });",
                "exec(`echo ${cmd}`, (err, stdout) => use(stdout));",
                "const r = exec2.getExecOutput('git', [cmd]);",
                "",
            ].join("\n")
        );
        expect(origins(t, decl(t, "dir = process.cwd()"))).toEqual(["working-directory CallExpression(process.cwd())"]);
        expect(origins(t, decl(t, "home = os.homedir()"))).toEqual(["platform CallExpression(os.homedir())"]);
        const out = decl(t, "out = execSync(cmd, { env: { K: process.env.K }, cwd: dir })");
        expect(origins(t, out)).toEqual([
            "child-process CallExpression(execSync(cmd, { env: { K: process.env.K }, cwd: dir }))",
        ]);
        const cp = t.sem("ChildProcess", "execSync(cmd, { env: { K: process.env.K }, cwd: dir })");
        expect(t.h.props(cp)).toEqual({ api: "child_process.execSync", shell: true });
        const argv = proc(t, "ProcessArgument", "argv[2]");
        expect(t.kinds(t.path(argv, cp.id))).toEqual([
            "value/ARGV",
            "value/DECLARE",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
        const env = t.path(proc(t, "EnvironmentEntry", "K"), cp.id)!;
        expect(env.edges.at(-1)).toMatchObject({ via: "ARGUMENT", channel: "environment" });
        // Hard negatives: nothing given to a child process comes back out of it.
        expect(t.path(argv, out)).toBeNull();
        expect(t.path(argv, t.ast("Identifier", "stdout", 1))).toBeNull();
        expect(t.path(argv, decl(t, "r = exec2.getExecOutput('git', [cmd])"))).toBeNull();
        expect(origins(t, t.ast("Identifier", "stdout", 1))).toEqual([
            "child-process CallExpression(exec(`echo ${cmd}`, (err, stdout) => use(stdout)))",
        ]);
        expect(t.path(argv, t.sem("ChildProcess", "exec2.getExecOutput('git', [cmd])").id)).not.toBeNull();
        expect(t.f.boundary(cp.id, "forward").kind).toBe("child-process");
        invariants(t.graph);
    });

    it("keeps unmodelled members of the modelled modules explicit (OpaqueCall, ExternalReference)", () => {
        const t = js('const fs = require("fs");\nconst e = fs.existsSync(p);\nprocess.on("exit", f);\n');
        expect(t.h.all("OpaqueCall").map((o) => [o.name, t.h.props(o).reason])).toEqual([
            ["fs.existsSync", "fs.existsSync: external API without a model"],
            ["process.on", "process.on: external API without a model"],
        ]);
    });
});

describe("node models: fs operations and their records for the runner layer", () => {
    const t = js(
        [
            'const fs = require("fs");',
            'const path = require("node:path");',
            'const fsp = require("fs/promises");',
            "const name = process.argv[2];",
            "fs.appendFileSync(process.env.GITHUB_OUTPUT, `result=${name}\\n`);",
            'const out = path.join(__dirname, "out", "a.txt");',
            "fs.writeFileSync(out, 'v=' + name);",
            "const text = fs.readFileSync(`${process.env.RUNNER_TEMP}/in.txt`, 'utf8');",
            "if (text) fs.writeFile('rel/b.txt', text, () => {});",
            "fs.readFile(path.resolve('c.txt'), (err, data) => use(data));",
            "async function later() { await fsp.appendFile(process.env.HOME + '/log', name); }",
            "fs.writeFileSync(name, 'x');",
            "",
        ].join("\n")
    );
    it("creates FileRead / FileWrite nodes: content in, path as selector, read content out", () => {
        const w = t.sem("FileWrite", "fs.appendFileSync(process.env.GITHUB_OUTPUT, `result=${name}\\n`)");
        expect([w.name, t.h.props(w)]).toEqual([
            "GITHUB_OUTPUT",
            { api: "fs.appendFileSync", append: true, base: "runner-file", path: "GITHUB_OUTPUT" },
        ]);
        expect(t.kinds(t.path(proc(t, "ProcessArgument", "argv[2]"), w.id))).toEqual([
            "value/ARGV",
            "value/DECLARE",
            "value/REACHES",
            "interpolate/TEMPLATE",
            "value/ARGUMENT",
        ]);
        expect(t.path(proc(t, "EnvironmentEntry", "GITHUB_OUTPUT"), w.id)!.edges.at(-1)).toMatchObject({
            kind: "selector",
            channel: "path",
        });
        const read = t.sem("FileRead", "fs.readFileSync(`${process.env.RUNNER_TEMP}/in.txt`, 'utf8')");
        expect(t.kinds(t.path(read.id, t.sem("FileWrite", "fs.writeFile('rel/b.txt', text, () => {})").id))).toEqual([
            "value/MODEL",
            "value/DECLARE",
            "value/REACHES",
            "value/ARGUMENT",
        ]);
        // A callback read: the data parameter, through the readFile call's site.
        const cb = t.sem("FileRead", "fs.readFile(path.resolve('c.txt'), (err, data) => use(data))");
        expect(t.kinds(t.path(cb.id, t.ast("Identifier", "data", 1)))).toEqual(["value/MODEL/enter", "value/REACHES"]);
        invariants(t.graph);
    });

    it("records each module's file operations with static paths, content segments, order and conditionality", () => {
        const ops = t.node.operations.get("a.js")!;
        const seg = (s: { text: string } | { value: string }) => ("text" in s ? s.text : `<${t.label(s.value)}>`);
        expect(
            ops.map((o) => [t.g.node(o.node).type, o.kind, o.path, o.content?.map(seg) ?? null, o.conditional, o.order])
        ).toEqual([
            [
                "FileWrite",
                "append",
                { base: "runner-file", text: "GITHUB_OUTPUT" },
                ["result=", "<Identifier(name)>", "\n"],
                false,
                0,
            ],
            [
                "FileWrite",
                "write",
                { base: "workspace", text: "out/a.txt", relativeTo: "dirname" },
                ["v=", "<Identifier(name)>"],
                false,
                1,
            ],
            ["FileRead", "read", { base: "runner-temp", text: "in.txt" }, null, false, 2],
            ["FileWrite", "write", { base: "workspace", text: "rel/b.txt", relativeTo: "cwd" }, null, true, 3],
            ["FileRead", "read", { base: "workspace", text: "c.txt", relativeTo: "cwd" }, null, false, 4],
            ["FileWrite", "write", { base: "unknown", text: null, reason: "path not static" }, ["x"], false, 5],
            ["FileWrite", "append", { base: "home", text: "log" }, null, true, 6],
        ]);
    });

    it("makes relative paths unknown after process.chdir", () => {
        const s = js(
            'const fs = require("fs");\nfs.writeFileSync("a", "1");\nprocess.chdir("sub");\nfs.writeFileSync("b", "2");\n'
        );
        expect(s.node.operations.get("a.js")!.map((o) => o.path)).toEqual([
            { base: "workspace", text: "a", relativeTo: "cwd" },
            { base: "unknown", text: null, reason: "working directory changed by process.chdir" },
        ]);
    });
});

describe("node models: process summaries over local imports", () => {
    it("binds a required helper's process reads to the entry's process", () => {
        const t = js({
            "main.js": 'const h = require("./lib/helper");\nconsole.log(h.token(), process.argv[2]);\n',
            "lib/helper.js": "exports.token = () => process.env.TOKEN;\n",
            "other.js": "console.log(process.env.OTHER);\n",
        });
        const main = t.node.programs.get("main.js")!;
        expect(main).toEqual({
            shebang: false,
            argv: { "2": [proc(t, "ProcessArgument", "argv[2]", "main.js")] },
            env: { TOKEN: [proc(t, "EnvironmentEntry", "TOKEN", "lib/helper.js")] },
            stdin: [],
            stdout: [proc(t, "StandardStream", "stdout", "main.js")],
        });
        // Not imported: not part of main's process (hard negative).
        expect(Object.keys(main.env)).not.toContain("OTHER");
        expect(t.node.programs.get("lib/helper.js")!.env).toEqual(main.env);
    });
});

describe("node module resolution over the repository snapshot", () => {
    const t = js(`dir:${FIXTURES}phase6-node/resolve`);
    const imports = (file: string) =>
        t.graph.edges
            .filter((e) => e.rel === "IMPORTS" && t.graph.node(e.from).file === file)
            .map((e) => {
                const [p, to] = [JSON.parse(e.props!), t.graph.node(e.to)];
                return `${p.specifier} -> ${to.type === "UnresolvedReference" ? `? ${t.h.props(to).reason}` : `${to.type} ${to.name}`}${p.resolvedFrom ? ` (${p.resolvedFrom})` : ""}`;
            });
    it("probes CommonJS paths, directories and package main; resolves self-references via exports; keeps the rest external", () => {
        expect(imports("main.js")).toEqual([
            "./lib/util -> Module lib/util.js (extension)",
            "./lib -> Module lib/index.js (index)",
            "./data.json -> File data.json (exact)",
            "./data -> File data.json (extension)",
            "./pkg -> Module pkg/src/entry.js (package-main)",
            "lodash -> ExternalReference lodash",
            "../outside.js -> ? path leaves the repository",
            "fs -> ExternalReference fs",
            "local-lib -> ExternalReference local-lib", // B11: in node_modules (never read), not the same-named directory
            "fixture-root/util -> Module lib/util.js (package-exports)",
        ]);
    });

    it("resolves ES module specifiers exactly (a missing extension is unresolved)", () => {
        expect(imports("esm.mjs")).toEqual([
            "./lib/util -> ? ESM requires the full path (no extension or index lookup; require() would load lib/util.js)",
            "./lib/util.js -> Module lib/util.js (exact)",
            "local-lib -> ExternalReference local-lib",
            "local-lib/missing -> ExternalReference local-lib/missing",
        ]);
    });

    it("explains a JSON import's value as the file's content", () => {
        const json = t.h.one("File", { name: "data.json" });
        expect([json.language, t.h.props(json)]).toEqual([
            "json",
            { notParsed: "JSON data (its value is the file's content, not analysed as code)" },
        ]);
        expect(t.f.boundary(json.id, "backward")).toEqual({
            kind: "file-content",
            detail: "repository file data.json: JSON data (its value is the file's content, not analysed as code)",
        });
        expect(
            t.f.trace({ to: [t.ast("CallExpression", 'require("./data.json")')] }).paths.map((p) => p.end.kind)
        ).toEqual(["file-content"]);
        invariants(t.graph);
    });

    it("never leaves the repository or reads node_modules", () => {
        const r = nodeResolver(
            new Map([["a.js", "F"]]),
            new Set(["a.js", "node_modules/x/index.js"]),
            new Map([["package.json", '{"name":"root"}']])
        );
        expect([
            r("a.js", "/etc/passwd", "require"),
            r("a.js", "../x", "require"),
            r("a.js", "x", "require"),
            r("a.js", "node:fs", "esm"),
            r("a.js", "#internal", "esm"),
            r("a.js", "./a", "require"),
        ]).toEqual([
            { unresolved: "absolute path (outside the repository)" },
            { unresolved: "path leaves the repository" },
            { external: "x" },
            { external: "node:fs" },
            { unresolved: "package.json imports (#) are not modelled" },
            { module: "F", resolvedFrom: "extension" },
        ]);
    });
});
