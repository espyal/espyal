// Node.js API models (Phase 6, Stage 5): the process (argv, environment, standard streams, working directory), fs file
// operations, child processes, os, and the process summary a Bash command binds when it runs a module. Models are found
// through bindings only (the unshadowed global `process` / `console`, an import or require of the module specifier;
// see dataflow.ts), never by a bare function name. Value semantics only: no source / sink judgement.
// Runtime facts: phase6-js-runtime.md (J3 env / cwd / argv, J7 exec, J11 `node f.js args`), Node.js v24 docs
// (nodejs/node v24.x @ 48eb0a95: doc/api/process.md 897-911 argv, 1207-1213 cwd; fs.md; child_process.md; os.md).
//   - process.argv[i] -> ProcessArgument i (0 = node, 1 = the script, 2+ = the user's arguments); process.argv (whole,
//     `.length`, a computed index) -> ProcessArgument `@`; process.argv.slice(k) keeps the offset, so
//     `const [a, b] = process.argv.slice(2)` binds argv[2] and argv[3];
//   - process.env.X / process.env["X"] / `const { X } = process.env` -> EnvironmentEntry X of the module; a computed
//     name, or the environment as a whole value (`{ ...process.env }`, passed to a call) -> EnvironmentEntry `@`, which
//     no invocation binds by name (explained as `dynamic`). A write `process.env.X = v` (dataflow.ts storeInto) flows v
//     into the module's EnvironmentEntry X (possible; a computed name: `@`) and makes the reads of a written name (of
//     every name, after a computed write) possible in every module: the inherited value may have been replaced;
//   - console.log / info / debug, process.stdout.write -> StandardStream stdout; console.error / warn / trace,
//     process.stderr.write -> stderr; process.stdin, fs.readFileSync(0 | "/dev/stdin") <- stdin;
//   - process.cwd(): no inflow (explained as the working directory); process.chdir(): relative paths of later file
//     operations unknown; process.exit / other process members: no value effect / default member reads;
//   - fs read / write / append (sync, callback, fs.promises, fs/promises) -> FileRead / FileWrite: the path flows in as
//     `selector`, the content into the FileWrite, the FileRead into the result (callback data parameter); per module a
//     file operation record (JsFileOperation) for the runner layer (Stage 7);
//   - child_process exec / execSync / execFile / execFileSync / spawn / spawnSync / fork, @actions/exec exec /
//     getExecOutput -> ChildProcess (command, arguments, options in; the `env` option on channel environment); the result
//     and callback parameters have no inflow (explained as child-process). Command text is never parsed (J7);
//   - os.*: no inflow (explained as platform); path.*: the builtin transform table, plus static path tracking;
//   - GitHub Actions toolkit by specifier (phase6-js-runtime.md, actions/toolkit 01538f29: @actions/core 3.1.0,
//     @actions/github 9.1.1, @actions/exec 3.0.0): core.getInput / getBooleanInput / getMultilineInput -> a `transform`
//     of EnvironmentEntry INPUT_<NAME> (J2, J5; bound to the action's Input by binding.ts, or inherited like any
//     variable when a shell runs the module); getState -> STATE_<name>; setOutput / exportVariable / saveState / addPath
//     -> a FileWrite appending `name<<ghadelimiter_<uuid>`, the value, the delimiter (GITHUB_PATH: the line) to the
//     runner file (J4), exportVariable also into the process's own EnvironmentEntry (possible); info / debug / notice /
//     warning / error -> stdout; setSecret / setFailed / groups: no value effect; summary and the rest: the default.
//     @actions/github context.payload and a read of the file at GITHUB_EVENT_PATH -> Phase 2's `github.event`;
//     context.sha / eventName / … -> the GITHUB_* EnvironmentEntry it is read from, repo -> GITHUB_REPOSITORY (J6).
//     Bundled (ncc) copies of the toolkit are not recognised (J9: `__nccwpck_require__` ids, no fingerprinting).
// Anything else under these modules falls back to the default: an ExternalReference callee and an OpaqueCall.
import { posix } from "node:path";
import { FILE_COMMANDS, type Program } from "../bash/semantics.js";
import type { Graph } from "../graph.js";
import { nodeId } from "../schema.js";
import type { PathRef, Segment } from "../gha/runner/interface.js";
import type { JsNode } from "./frontend.js";
import { builtinModels, METHODS, WRAPPER_APIS, type JsModel, type ModelApi, type ModelResult } from "./models.js";
import { FUNCTION_TYPES, isMember, memberKey, staticString, type JsModule } from "./semantics.js";
import type { JsAnalysis } from "./dataflow.js";

/** A path an fs call names, as far as it is static. `relativeTo`: `cwd` for a path relative to the process's working
 * directory (known per invocation only: Stage 7 joins it), `dirname` when built from `__dirname` (then `text` is already
 * relative to the workspace, the module's directory joined). Bases as PathRef (runner-file: text = the variable name). */
export type JsPathRef = {
    base: PathRef["base"];
    text: string | null;
    relativeTo?: "cwd" | "dirname";
    reason?: string;
};
/** One fs operation of a module, for the runner layer: Stage 7 turns it into a ResourceOperation per invocation chain
 * (joining `cwd` paths with the invocation's directory, adding the context and order of the invoking site). */
export type JsFileOperation = {
    node: string; // FileRead / FileWrite
    kind: "write" | "append" | "read";
    path: JsPathRef;
    content?: Segment[]; // written text, when it has static parts (template literal, concatenation, literal)
    conditional: boolean; // in a branch, loop, callback or function body
    order: number; // position among the module's operations (top-level code in source order, then function bodies)
};

type Part = { text: string } | { env: string } | { anchor: "cwd" | "dirname" };
const BASES: Record<string, PathRef["base"]> = {
    GITHUB_WORKSPACE: "workspace",
    RUNNER_TEMP: "runner-temp",
    HOME: "home",
};
const LAST = Number.MAX_SAFE_INTEGER;
const isText = (p: Part): p is { text: string } => "text" in p;

/** J2 (phase6-js-runtime.md; runner Handler.cs 182, toolkit core.ts 151-163): the environment variable of an action
 * input: `INPUT_` + the name with spaces replaced by `_`, upper-cased (hyphens kept). */
export const inputVariable = (name: string) => `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
/** @actions/core's file-command delimiter (J4: `ghadelimiter_${randomUUID()}`, file-command.ts 27-47), as static text. */
const DELIMITER = "ghadelimiter_<uuid>";

/** The Node.js and GitHub Actions toolkit models (with the builtin table), the fs operations they found, and the
 * process summaries. `g`: the graph being built (the toolkit's event payload is GitHub's `github.event`). */
export function nodeModels(g: Graph) {
    const reg = builtinModels();
    // Static text of values (paths): parts by AST id, recorded by the models as they run (args before calls).
    const statics = new Map<string, Part[]>();
    const ops = new Map<
        string,
        {
            m: JsModule;
            ast: JsNode;
            kind: JsFileOperation["kind"];
            path?: JsNode;
            data?: JsNode;
            fixed?: { path: JsPathRef; content: Segment[] }; // a toolkit file command: known path and text structure
        }
    >();
    const chdirs = new Map<string, Set<JsNode>>(); // module file -> process.chdir calls

    // ---- static values ----
    const reassigned = new WeakMap<JsModule, Set<string>>();
    /** Variables written more than once (assignments, updates, loop heads, several declarations). */
    const written = (m: JsModule) => {
        let s = reassigned.get(m);
        if (s) return s;
        s = new Set();
        const count = new Map<string, number>();
        for (const v of m.bindings.values()) count.set(v.id, (count.get(v.id) ?? 0) + 1);
        for (const [k, c] of count) if (c > 1) s.add(k);
        for (const n of m.result.nodes) {
            const t =
                n.type === "AssignmentExpression"
                    ? m.kid(n, "left")
                    : n.type === "UpdateExpression"
                      ? m.kid(n, "argument")
                      : n.type === "ForInStatement" || n.type === "ForOfStatement"
                        ? m.kid(n, "left")
                        : null;
            const v = t?.type === "Identifier" ? m.refs.get(t.id)?.v : null;
            if (v) s.add(v.id);
        }
        reassigned.set(m, s);
        return s;
    };
    /** A variable's only value: its declarator's initializer (or the parts a model gave its binding), else null. */
    const single = (m: JsModule, n: JsNode): JsNode | null => {
        const v = m.refs.get(n.id)?.v;
        if (!v || !["const", "let", "var"].includes(v.kind) || written(m).has(v.id)) return null;
        const d = v.decl.parent;
        return d?.type === "VariableDeclarator" && v.decl.key === "id" ? m.kid(d, "init") : v.decl;
    };
    const desc = (m: JsModule, n: JsNode | null, depth = 0): Part[] | null => {
        if (!n || depth > 8) return null;
        const st = staticString(m, n);
        if (st !== null) return [{ text: st }];
        const known = statics.get(n.id);
        if (known) return known;
        if (n.type === "TemplateLiteral") {
            const out: Part[] = [];
            const qs = m.kids(n, "quasis");
            const es = m.kids(n, "expressions");
            for (let i = 0; i < qs.length; i++) {
                out.push({ text: String((qs[i]!.native.value as { cooked?: string }).cooked ?? "") });
                if (i < es.length) {
                    const e = desc(m, es[i], depth + 1);
                    if (!e) return null;
                    out.push(...e);
                }
            }
            return out;
        }
        if (n.type === "BinaryExpression" && n.native.operator === "+") {
            const [a, b] = [desc(m, m.kid(n, "left"), depth + 1), desc(m, m.kid(n, "right"), depth + 1)];
            return a && b ? [...a, ...b] : null;
        }
        if (n.type === "Identifier") {
            const ref = m.refs.get(n.id);
            if (ref?.resolution === "global" && n.native.name === "__dirname") return [{ anchor: "dirname" }];
            const init = single(m, n);
            return init && init !== n ? desc(m, init, depth + 1) : null;
        }
        return null;
    };
    /** The written text's structure: literal parts, and the values spliced in (template expressions, operands). */
    const segments = (m: JsModule, n: JsNode, depth = 0): Segment[] => {
        const st = staticString(m, n);
        if (st !== null) return [{ text: st }];
        if (depth < 8 && n.type === "TemplateLiteral") {
            const qs = m.kids(n, "quasis");
            const es = m.kids(n, "expressions");
            return qs.flatMap((q, i) => [
                { text: String((q!.native.value as { cooked?: string }).cooked ?? "") },
                ...(i < es.length ? segments(m, es[i]!, depth + 1) : []),
            ]);
        }
        if (depth < 8 && n.type === "BinaryExpression" && n.native.operator === "+")
            return [...segments(m, m.kid(n, "left")!, depth + 1), ...segments(m, m.kid(n, "right")!, depth + 1)];
        if (depth < 8 && n.type === "Identifier") {
            const init = single(m, n);
            if (init && init !== n && init.type !== "Identifier") {
                const s = segments(m, init, depth + 1);
                if (s.some((x) => "text" in x)) return s;
            }
        }
        return [{ value: n.id }];
    };
    const unknown = (reason: string): JsPathRef => ({ base: "unknown", text: null, reason });
    /** Parts -> a path: a runner file (exactly `process.env.GITHUB_OUTPUT` …), a runner directory variable or
     * `__dirname` / the working directory + static rest, a static absolute or (cwd-)relative path. */
    const toPath = (m: JsModule, parts: Part[] | null, moved: boolean): JsPathRef => {
        // Adjacent literal parts as one, empty ones dropped (`${process.env.RUNNER_TEMP}/x` starts with "").
        parts = (parts ?? []).reduce<Part[]>((out, x) => {
            const last = out.at(-1);
            if (isText(x) && !x.text) return out;
            if (isText(x) && last && isText(last)) out[out.length - 1] = { text: last.text + x.text };
            else out.push(x);
            return out;
        }, []);
        if (!parts.length) return unknown("path not static");
        const [head, ...rest] = parts;
        const tail = rest.every(isText) ? rest.map((p) => p.text).join("") : null;
        const under = (t: string | null) => t !== null && (t === "" || t.startsWith("/"));
        if ("env" in head) {
            if (FILE_COMMANDS.includes(head.env))
                return tail === "" ? { base: "runner-file", text: head.env } : unknown(`a path built on ${head.env}`);
            const base = BASES[head.env];
            if (!base) return unknown(`path from environment variable ${head.env}`);
            if (!under(tail)) return unknown("path not static");
            const text = posix.normalize(tail!.slice(1) || ".");
            return text === ".." || text.startsWith("../")
                ? unknown(`path leaves the ${base} directory`)
                : { base, text };
        }
        if ("anchor" in head) {
            if (!under(tail)) return unknown("path not static");
            if (head.anchor === "cwd")
                return moved
                    ? unknown("working directory changed by process.chdir")
                    : { base: "workspace", text: posix.normalize(tail!.slice(1) || "."), relativeTo: "cwd" };
            const text = posix.normalize(posix.join(posix.dirname(m.file), tail!.slice(1) || "."));
            return text === ".." || text.startsWith("../")
                ? unknown("path leaves the repository")
                : { base: "workspace", text, relativeTo: "dirname" };
        }
        if (!parts.every(isText)) return unknown("path not static");
        const s = parts.map((p) => (p as { text: string }).text).join("");
        if (!s) return unknown("empty path");
        if (s.startsWith("/")) return { base: "absolute", text: posix.normalize(s) };
        // fs resolves relative paths against process.cwd() (J11); fs does not expand `~`.
        return moved
            ? unknown("working directory changed by process.chdir")
            : { base: "workspace", text: posix.normalize(s), relativeTo: "cwd" };
    };

    // ---- process ----
    const argvNode = (api: ModelApi, i: string) =>
        api.declare("ProcessArgument", i, { index: i }, i === "@" ? "argv" : `argv[${i}]`);
    const envNode = (api: ModelApi, name: string) => api.declare("EnvironmentEntry", name, {}, name);
    const stream = (api: ModelApi, which: string) => api.declare("StandardStream", which, { stream: which }, which);
    /** The node is the object of a member read (`process.env` in `process.env.X`): not a whole-value use. */
    const objectOf = (n: JsNode) => n.parent !== null && isMember(n.parent) && n.key === "object";
    /** The argv offset of a value's API path: ["argv"] 0, ["argv", "slice:k"] k; else null. */
    const offset = (path: string[]) => {
        if (path[0] !== "argv") return null;
        const sl = /^slice:(\d+)$/.exec(path[1] ?? "");
        return sl ? { off: +sl[1], rest: path.slice(2) } : { off: 0, rest: path.slice(1) };
    };
    const argvMember = (api: ModelApi): ModelResult | null => {
        const o = offset(api.base.path)!;
        // `process.argv[2]`: only the element is read, not the array.
        const indexed = objectOf(api.node) && /^\d+$/.test(memberKey(api.module, api.node.parent!) ?? "");
        if (!o.rest.length)
            return indexed
                ? { shape: { ext: api.base } }
                : { value: { id: argvNode(api, "@"), kind: "value", via: "ARGV" }, shape: { ext: api.base } };
        if (o.rest.length > 1) return null;
        const k = o.rest[0];
        if (/^\d+$/.test(k))
            return {
                value: { id: argvNode(api, String(o.off + +k)), kind: "value", via: "ARGV" },
                shape: { prim: "string" },
            };
        if (k === "*") return { value: { id: argvNode(api, "@"), kind: "member", via: "ARGV" } };
        if (k === "length") return { value: { id: argvNode(api, "@"), kind: "size", via: "ARGV" } };
        return null; // a method, called next (argvCall), or another property: a member of the array
    };
    const argvCall = (api: ModelApi): ModelResult | null => {
        const o = offset(api.base.path);
        if (!o || o.rest.length !== 1) return null;
        const k = o.rest[0];
        if (k === "slice") {
            const a = api.args[0] && !api.args[0].spread ? staticString(api.module, api.args[0].ast) : null;
            api.transfer({ receiver: "member" });
            if (api.args.length === 1 && a !== null && /^\d+$/.test(a))
                return { shape: { ext: { ...api.base, path: ["argv", `slice:${o.off + +a}`] } } };
            return {};
        }
        if (!Object.hasOwn(METHODS, k)) return null;
        api.transfer(METHODS[k]);
        return {};
    };
    const processModel: JsModel = {
        member: (api) => {
            const [head, ...rest] = api.base.path;
            if (head === "argv") return argvMember(api);
            if (head === "env") {
                if (!rest.length)
                    return objectOf(api.node)
                        ? { shape: { ext: api.base } }
                        : { value: { id: envNode(api, "@"), kind: "value", via: "ENV" }, shape: { ext: api.base } };
                if (rest.length > 1) return null;
                // An environment variable's value is a string (when set).
                if (rest[0] === "*")
                    return { value: { id: envNode(api, "@"), kind: "member", via: "ENV" }, shape: { prim: "string" } };
                statics.set(api.node.id, [{ env: rest[0] }]);
                return { value: { id: envNode(api, rest[0]), kind: "value", via: "ENV" }, shape: { prim: "string" } };
            }
            if (head === "stdin" && !rest.length)
                return { value: { id: stream(api, "stdin"), kind: "value", via: "STDIN" }, shape: { ext: api.base } };
            return null;
        },
        call: (api) => {
            const p = api.base.path.join(".");
            if (api.base.path[0] === "argv") return argvCall(api);
            if (p === "stdout.write" || p === "stderr.write") {
                const a = api.args[0];
                if (a?.id) api.flow(a.id, stream(api, p.split(".")[0]), { kind: "value", via: "STDOUT" });
                return {};
            }
            if (
                (p === "stdin.on" || p === "stdin.once") &&
                api.receiver &&
                staticString(api.module, api.args[0]?.ast ?? null) === "data"
            ) {
                api.callback(1, [api.receiver], { kind: "value", via: "STDIN" });
                return {};
            }
            if (p === "cwd") {
                statics.set(api.node.id, [{ anchor: "cwd" }]);
                return {}; // no inflow: the process's working directory (flow.ts explains it)
            }
            if (p === "chdir") {
                const s = chdirs.get(api.module.file) ?? new Set();
                chdirs.set(api.module.file, s.add(api.node));
                return {};
            }
            if (p === "exit") return {}; // the exit code only
            return null;
        },
    };
    // console (https://nodejs.org/docs/latest-v24.x/api/console.html): log / info / debug / dir / table print to stdout;
    // error / warn / trace to stderr. Several arguments are formatted into one line (as echo: interpolate).
    const CONSOLE: Record<string, string> = {
        log: "stdout",
        info: "stdout",
        debug: "stdout",
        error: "stderr",
        warn: "stderr",
        trace: "stderr",
    };
    const consoleModel: JsModel = {
        call: (api) => {
            const which = api.base.path.length === 1 ? CONSOLE[api.base.path[0]] : undefined;
            if (!which) return null;
            const to = stream(api, which);
            const kind = api.args.length === 1 && !api.args[0].spread ? "value" : "interpolate";
            for (const a of api.args) if (a.id) api.flow(a.id, to, { kind, via: "STDOUT" });
            return {};
        },
    };

    // ---- fs (https://nodejs.org/docs/latest-v24.x/api/fs.html) ----
    const lastFn = (api: ModelApi) => {
        for (let i = api.args.length - 1; i >= 0; i--) if (api.args[i].shape.fns?.length) return i;
        return -1;
    };
    /** The path argument as far as static (before any process.chdir is known): node name and props. */
    const shown = (api: ModelApi) => {
        const a = api.args[0];
        const r = a && !a.spread ? toPath(api.module, desc(api.module, a.ast), false) : unknown("no path argument");
        return { base: r.base, path: r.text ?? undefined };
    };
    const fs: JsModel = {
        call: (api) => {
            const promises = api.base.name.endsWith("/promises") || api.base.path[0] === "promises";
            const path = api.base.path[0] === "promises" ? api.base.path.slice(1) : api.base.path;
            if (path.length !== 1) return null;
            const fn = path[0];
            const reads = promises ? ["readFile"] : ["readFile", "readFileSync", "createReadStream"];
            const writes = promises
                ? ["writeFile", "appendFile"]
                : ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "createWriteStream"];
            if (!reads.includes(fn) && !writes.includes(fn)) return null;
            const callback = !promises && (fn === "readFile" || fn === "writeFile" || fn === "appendFile");
            const cb = callback ? lastFn(api) : -1;
            const [p, data] = api.args;
            const name = `${api.base.name}.${api.base.path.join(".")}`;
            const fixed = p && !p.spread ? staticString(api.module, p.ast) : null;
            // A number is a file descriptor (0 / 1 / 2: the standard streams); a string is always a path, so "1" is a
            // file named 1 in the working directory (https://nodejs.org/docs/latest-v22.x/api/fs.html#file-paths).
            const fd = p?.ast.type === "NumericLiteral" ? fixed : null;
            if (reads.includes(fn)) {
                // fd 0 is the process's standard input.
                const stdin = fd === "0" || fixed === "/dev/stdin";
                const from = stdin
                    ? stream(api, "stdin")
                    : api.semantic("FileRead", api.node, "read", { api: name, ...shown(api) }, shown(api).path);
                if (p?.id && !stdin) api.flow(p.id, from, { kind: "selector", via: "ARGUMENT", channel: "path" });
                const via = stdin ? "STDIN" : "MODEL";
                if (callback) api.callback(cb, [null, from], { kind: "value", via });
                else api.flow(from, api.node.id, { kind: "value", via });
                // J3 / J6: the file at GITHUB_EVENT_PATH is the event payload the runner writes (ExecutionContext.cs
                // 1322-1334): GitHub's github.event, not job file state.
                const parts = p && !p.spread ? desc(api.module, p.ast) : null;
                if (!stdin && parts?.length === 1 && "env" in parts[0] && parts[0].env === "GITHUB_EVENT_PATH")
                    api.flow(event(), from, { kind: "value", via: "MODEL" });
                else if (via === "MODEL") ops.set(from, { m: api.module, ast: api.node, kind: "read", path: p?.ast });
                // readFileSync(p, "utf8"): an encoding gives a string (a Buffer without one).
                const enc = fn === "readFileSync" && data && !data.spread && staticString(api.module, data.ast);
                return enc ? { shape: { prim: "string" } } : {};
            }
            const std =
                fd === "1" || fixed === "/dev/stdout"
                    ? "stdout"
                    : fd === "2" || fixed === "/dev/stderr"
                      ? "stderr"
                      : null;
            const append = fn.startsWith("append");
            const to = std
                ? stream(api, std)
                : api.semantic(
                      "FileWrite",
                      api.node,
                      "write",
                      { api: name, append: append || undefined, ...shown(api) },
                      shown(api).path
                  );
            if (p?.id && !std) api.flow(p.id, to, { kind: "selector", via: "ARGUMENT", channel: "path" });
            if (fn !== "createWriteStream" && data?.id && !data.shape.fns)
                api.flow(
                    data.id,
                    to,
                    std ? { kind: "value", via: "STDOUT" } : { kind: "value", via: "ARGUMENT", channel: "file" }
                );
            if (callback && cb >= 0) api.callback(cb, [], { kind: "value", via: "MODEL" });
            if (!std)
                ops.set(to, {
                    m: api.module,
                    ast: api.node,
                    kind: append ? "append" : "write",
                    path: p?.ast,
                    data: fn === "createWriteStream" ? undefined : data?.ast,
                });
            return {};
        },
    };

    // ---- child processes (J7): command, arguments and options end at the ChildProcess; results have no inflow ----
    const childModel = (fns: string[], shell: string[]): JsModel => ({
        call: (api) => {
            const fn = api.base.path.length === 1 ? api.base.path[0] : null;
            if (fn === null || !fns.includes(fn)) return null;
            const name = `${api.base.name}.${fn}`;
            const cp = api.semantic("ChildProcess", api.node, "child", { api: name, shell: shell.includes(fn) }, name);
            const m = api.module;
            api.args.forEach((a) => {
                if (a.shape.fns?.length) return; // a callback (bound below)
                if (a.ast.type !== "ObjectExpression" || a.spread) {
                    if (a.id) api.flow(a.id, cp, { kind: "value", via: "ARGUMENT", channel: "argument" });
                    return;
                }
                // An options object: `env` is the child's environment (it replaces process.env, J7), the rest arguments.
                for (const prop of m.kids(a.ast, "properties")) {
                    if (!prop) continue;
                    const v =
                        prop.type === "ObjectProperty"
                            ? m.kid(prop, "value")
                            : prop.type === "SpreadElement"
                              ? m.kid(prop, "argument")
                              : null;
                    if (!v) continue;
                    const key =
                        prop.type === "ObjectProperty" && !prop.native.computed
                            ? (m.kid(prop, "key")?.native.name ?? m.kid(prop, "key")?.native.value)
                            : null;
                    api.flow(v.id, cp, {
                        kind: "value",
                        via: "ARGUMENT",
                        channel: key === "env" ? "environment" : "argument",
                    });
                }
            });
            // exec / execFile callbacks (error, stdout, stderr): the child's output, as the call's result, no inflow.
            const cb = lastFn(api);
            if (cb >= 0) api.callback(cb, [api.node.id, api.node.id, api.node.id], { kind: "value", via: "MODEL" });
            return {};
        },
    });
    const CHILD = ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"];
    const child = childModel(CHILD, ["exec", "execSync"]);
    // os.* (https://nodejs.org/docs/latest-v24.x/api/os.html): facts about the machine; results have no inflow.
    const os: JsModel = { call: () => ({}) };
    // path.*: the builtin transform table, plus the static path of join / resolve for the file operation records.
    const builtinPath = reg.modules.get("path")!;
    const path: JsModel = {
        call: (api) => {
            const r = builtinPath.call!(api);
            const fn = api.base.path.at(-1);
            if (r && (fn === "join" || fn === "resolve") && api.base.path.length <= 2) {
                const parts = api.args.map((a) => (a.spread ? null : desc(api.module, a.ast)));
                if (parts.every((x) => x !== null)) {
                    let ps = parts as Part[][];
                    if (fn === "resolve") {
                        // From the last absolute (or anchored) argument; without one, from the working directory.
                        let i = ps.length - 1;
                        const abs = (x: Part[]) =>
                            !isText(x[0] ?? { text: "" }) || (x[0] as { text: string }).text.startsWith("/");
                        while (i >= 0 && !abs(ps[i])) i--;
                        ps = i >= 0 ? ps.slice(i) : [[{ anchor: "cwd" }], ...ps];
                    }
                    statics.set(
                        api.node.id,
                        ps.flatMap((x, i) => (i ? [{ text: "/" }, ...x] : x))
                    );
                }
            }
            return r;
        },
    };

    // ---- GitHub Actions toolkit (actions/toolkit 01538f29: @actions/core 3.1.0, @actions/github 9.1.1; modelled by
    // specifier, bundled copies not recognised, J9) ----
    /** Phase 2's synthetic `github.event` (gha/semantics.ts synthetic(): Context `github` DECLARES ContextProperty
     * `github.event`, provider "github"), made here when the JavaScript reads the payload first. */
    const event = () => {
        const ctx = nodeId("Context", "github-actions", "github");
        const id = nodeId("ContextProperty", "github-actions", "github.event");
        const node = (nid: string, type: string, name: string, props: Record<string, unknown>) =>
            g.addNode({ id: nid, layer: "synthetic", language: "github-actions", type, file: null, name, props });
        if (!g.nodes.has(ctx)) node(ctx, "Context", "github", { provider: "github" });
        if (!g.nodes.has(id)) {
            node(id, "ContextProperty", "github.event", { context: "github", provider: "github" });
            g.addEdge("DECLARES", ctx, id, { key: "github.event" });
        }
        return id;
    };
    const FILES: Record<string, string> = {
        setOutput: "GITHUB_OUTPUT",
        exportVariable: "GITHUB_ENV",
        saveState: "GITHUB_STATE",
        addPath: "GITHUB_PATH",
    };
    // J5 (core.ts 266-324): info is a plain stdout line, debug / notice / warning / error `::cmd::` lines on stdout.
    const LOG = ["info", "debug", "notice", "warning", "error"];
    const core: JsModel = {
        call: (api) => {
            if (api.base.path.length !== 1) return null;
            const fn = api.base.path[0];
            const [a0, a1] = api.args;
            const name = a0 && !a0.spread ? staticString(api.module, a0.ast) : null;
            const dynamic = (to: string) => {
                if (name === null && a0?.id) api.flow(a0.id, to, { kind: "selector", via: "ARGUMENT" });
            };
            if (fn === "getInput" || fn === "getBooleanInput" || fn === "getMultilineInput" || fn === "getState") {
                // J5: getInput* read process.env[INPUT_<NAME>] (J2) and trim / split / parse it; getState reads
                // process.env[STATE_<name>] (case kept). A computed name: the environment `@` (not bound by name).
                const ee = envNode(
                    api,
                    name === null ? "@" : fn === "getState" ? `STATE_${name}` : inputVariable(name)
                );
                api.flow(ee, api.node.id, { kind: fn === "getState" ? "value" : "transform", via: "ENV" });
                dynamic(api.node.id);
                if (fn === "getBooleanInput") return {};
                return { shape: { prim: fn === "getMultilineInput" ? "array" : "string" } };
            }
            if (Object.hasOwn(FILES, fn)) {
                // J4 (core.ts 83-93, 132-140, 217-225, 377-384; file-command.ts 11-47): an append to the step's
                // runner file: `name<<ghadelimiter_<uuid>`, the value, the delimiter (GITHUB_PATH: the line).
                const file = FILES[fn];
                const value = fn === "addPath" ? a0 : a1;
                const to = api.semantic(
                    "FileWrite",
                    api.node,
                    "write",
                    { api: `${api.base.name}.${fn}`, append: true, base: "runner-file", path: file },
                    file
                );
                if (fn !== "addPath" && name === null && a0?.id)
                    api.flow(a0.id, to, { kind: "value", via: "ARGUMENT", channel: "file" });
                if (value?.id && !value.spread)
                    api.flow(value.id, to, { kind: "value", via: "ARGUMENT", channel: "file" });
                const fixed = value && !value.spread ? staticString(api.module, value.ast) : null;
                const v: Segment =
                    fixed !== null ? { text: fixed } : value?.id && !value.spread ? { value: value.id } : { text: "" };
                const content: Segment[] =
                    fn === "addPath"
                        ? [v, { text: "\n" }]
                        : [
                              name !== null ? { text: `${name}<<${DELIMITER}\n` } : { value: a0?.id ?? api.node.id },
                              ...(name === null ? [{ text: `<<${DELIMITER}\n` }] : []),
                              "value" in v && name !== null ? { ...v, delimited: true } : v,
                              { text: `\n${DELIMITER}\n` },
                          ];
                ops.set(to, {
                    m: api.module,
                    ast: api.node,
                    kind: "append",
                    fixed: { path: { base: "runner-file", text: file }, content },
                });
                // J4: exportVariable also sets process.env[name] at once: later reads in this process may see it.
                if (fn === "exportVariable" && name !== null && value?.id)
                    api.flow(value.id, envNode(api, name), { kind: "value", via: "MODEL", certainty: "possible" });
                return {};
            }
            if (LOG.includes(fn)) {
                const out = stream(api, "stdout");
                for (const a of api.args.slice(0, 1))
                    if (a.id) api.flow(a.id, out, { kind: fn === "info" ? "value" : "interpolate", via: "STDOUT" });
                return {};
            }
            // J5: setSecret (`::add-mask::`), setFailed (exit code), isDebug, groups: no value effect modelled.
            if (["setSecret", "setFailed", "isDebug", "startGroup", "endGroup", "setCommandEcho"].includes(fn))
                return {};
            return null; // summary, group(fn), getIDToken …: the default (an ExternalReference callee, OpaqueCall)
        },
    };
    // J6 (context.ts 31-86): the context is read from the environment at module load: payload = the JSON file at
    // GITHUB_EVENT_PATH (github.event), scalar fields from GITHUB_* runner variables, repo from GITHUB_REPOSITORY.
    const CONTEXT: Record<string, string> = {
        eventName: "GITHUB_EVENT_NAME",
        sha: "GITHUB_SHA",
        ref: "GITHUB_REF",
        refName: "GITHUB_REF_NAME",
        refType: "GITHUB_REF_TYPE",
        workflow: "GITHUB_WORKFLOW",
        action: "GITHUB_ACTION",
        actor: "GITHUB_ACTOR",
        job: "GITHUB_JOB",
        runAttempt: "GITHUB_RUN_ATTEMPT",
        runNumber: "GITHUB_RUN_NUMBER",
        runId: "GITHUB_RUN_ID",
        apiUrl: "GITHUB_API_URL",
        serverUrl: "GITHUB_SERVER_URL",
        graphqlUrl: "GITHUB_GRAPHQL_URL",
    };
    // The GitHub API client (@actions/github getOctokit, @octokit/rest|core|action Octokit; github-script's getOctokit,
    // GS2): its requests are github-script's `github` client (GS4: an unknown effect; results have no inflow), so the
    // client is that wrapper API. The token and options end at the call's OpaqueCall.
    const octokitClient = (api: ModelApi): ModelResult => {
        api.opaque(
            `${api.base.name}.${api.base.path.join(".")}: creates the GitHub API client (requests not modelled, GS4)`
        );
        return { shape: { ext: WRAPPER_APIS.octokit.api } };
    };
    const github: JsModel = {
        call: (api) => (api.base.path.join(".") === "getOctokit" ? octokitClient(api) : null),
        member: (api) => {
            const [head, k, ...rest] = api.base.path;
            if (head !== "context" || k === undefined || rest.length) return null;
            if (k === "payload") return { value: { id: event(), kind: "value", via: "MODEL" } };
            // S2.2: github-script v9.0.0 bundles @actions/github 9.1.0, whose context has no refName / refType.
            if ((k === "refName" || k === "refType") && api.module.format === "github-script") return {};
            if (Object.hasOwn(CONTEXT, k))
                return {
                    value: { id: envNode(api, CONTEXT[k]), kind: /^run/.test(k) ? "transform" : "value", via: "ENV" },
                };
            if (k === "repo")
                return { value: { id: envNode(api, "GITHUB_REPOSITORY"), kind: "transform", via: "ENV" } };
            if (k === "issue") {
                // {...repo, number: (payload.issue || payload.pull_request || payload).number}
                api.flow(envNode(api, "GITHUB_REPOSITORY"), api.node.id, { kind: "transform", via: "ENV" });
                return { value: { id: event(), kind: "member", via: "MODEL" } };
            }
            return null;
        },
    };

    const set = (to: Map<string, JsModel>, m: JsModel, ...names: string[]) => names.forEach((n) => to.set(n, m));
    reg.globals.set("process", processModel);
    reg.globals.set("console", consoleModel);
    set(reg.modules, fs, "fs", "node:fs", "fs/promises", "node:fs/promises");
    set(reg.modules, child, "child_process", "node:child_process");
    reg.modules.set("@actions/exec", childModel(["exec", "getExecOutput"], []));
    reg.modules.set("@actions/core", core);
    reg.modules.set("@actions/github", github);
    const octokit: JsModel = { call: (api) => (api.base.path.join(".") === "Octokit" ? octokitClient(api) : null) };
    set(reg.modules, octokit, "@octokit/rest", "@octokit/core", "@octokit/action");
    // fetch (WHATWG Fetch, Node.js global since v18: https://nodejs.org/docs/latest-v24.x/api/globals.html#fetch): the
    // request is an unknown effect (its arguments end at an OpaqueCall) and the Response has no inflow; its body
    // readers json() / text() return the Response's content (https://fetch.spec.whatwg.org/#body-mixin).
    const fetchModel: JsModel = {
        call: (api) => {
            const p = api.base.path.join(".");
            if (p === "") {
                api.opaque("fetch: a network request, an unknown effect; the response is not modelled");
                return { shape: { ext: { ...api.base, path: ["response"] } } };
            }
            if (p !== "response.json" && p !== "response.text") return null;
            api.transfer({ receiver: "transform" });
            return {};
        },
    };
    reg.globals.set("fetch", fetchModel);
    set(reg.modules, os, "os", "node:os");
    set(reg.modules, path, "path", "node:path");

    /** Up the AST: whether the operation runs only on some paths, and whether it is in a function body. */
    const climb = (n: JsNode) => {
        let conditional = false;
        for (let x = n; x.parent; x = x.parent) {
            const p = x.parent;
            if (FUNCTION_TYPES.has(p.type)) return { conditional: true, fn: true };
            if (
                ((p.type === "IfStatement" || p.type === "ConditionalExpression") && x.key !== "test") ||
                (p.type === "LogicalExpression" && x.key === "right") ||
                (/^(For|ForIn|ForOf|While|DoWhile)Statement$/.test(p.type) &&
                    (x.key === "body" || x.key === "update")) ||
                p.type === "SwitchCase" ||
                p.type === "CatchClause" ||
                (p.type === "TryStatement" && x.key === "finalizer") ||
                /^Optional/.test(p.type)
            )
                conditional = true;
        }
        return { conditional, fn: false };
    };
    /** A heredoc `NAME<<D … D` whose delimiter D is dynamic text that the same write repeats as a whole line (the same
     * values, read once per call: a helper's `const delimiter = …`), with D as static text: the runner layer closes a
     * dynamic delimiter only at a static line, so the record would otherwise run over the next records. The value
     * segments stay dynamic (they may still hold lines of their own: records of unknown name). shortcut: only for
     * per-site helper records; the general fix is a dynamic-delimiter match in the runner's record parser
     * (src/gha/runner/state.ts records()). */
    const closeDelimiters = (content: Segment[]): Segment[] => {
        const lines: Segment[][] = [[]];
        for (const x of content)
            if ("text" in x)
                x.text.split("\n").forEach((t, i) => {
                    if (i) lines.push([]);
                    if (t) lines.at(-1)!.push({ text: t });
                });
            else lines.at(-1)!.push(x);
        const same = (a: Segment[], b: Segment[]) => JSON.stringify(a) === JSON.stringify(b);
        for (const [li, l] of lines.entries()) {
            const k = l.findIndex((x) => "text" in x && x.text.includes("<<"));
            if (k < 0) continue;
            const t = (l[k] as { text: string }).text;
            const d = [
                ...(t.slice(t.indexOf("<<") + 2) ? [{ text: t.slice(t.indexOf("<<") + 2) }] : []),
                ...l.slice(k + 1),
            ];
            if (!d.some((x) => "value" in x)) continue;
            const ends = lines.slice(li + 1).filter((x) => same(x, d));
            if (!ends.length) continue;
            l.splice(k, l.length - k, { text: `${t.slice(0, t.indexOf("<<") + 2)}<delimiter>` });
            for (const e of ends) e.splice(0, e.length, { text: "<delimiter>" });
        }
        return lines.flatMap((l, i) => (i ? [{ text: "\n" }, ...l] : l));
    };
    /** The written text of an operation in a function whose content splices the function's own parameters (a helper
     * `setOutput(name, value)` appending `${name}<<…` to GITHUB_OUTPUT): one content per call site of the function in
     * its module, each parameter replaced by that site's argument (its static text, else its value); `complete` when
     * those are all the analysed calls of the function. Null when no segment is an unreassigned plain parameter or no
     * site qualifies. shortcut: a call from another module (an exported helper) or with a spread argument keeps the
     * parametric text (records of unknown name); upgrade when a measured case needs them. */
    const perSite = (g: Graph, m: JsModule, ast: JsNode, content: Segment[]) => {
        let fnAst: JsNode | null = ast.parent;
        while (fnAst && !FUNCTION_TYPES.has(fnAst.type)) fnAst = fnAst.parent;
        const fn = fnAst ? m.functions.get(fnAst.id) : undefined;
        if (!fn) return null;
        const param = (id: string) => {
            const v = m.refs.get(id)?.v;
            if (!v || v.kind !== "param" || written(m).has(v.id)) return null;
            return fn.params.find((p) => p.ast.id === p.target.id && p.target.id === v.decl.id) ?? null;
        };
        const params = content.map((x) => ("value" in x ? param(x.value) : null));
        if (!params.some((p) => p)) return null;
        const out: { content: Segment[]; at: number }[] = [];
        const callers = new Set(g.edges.filter((e) => e.rel === "CALLS" && e.to === fn.id).map((e) => e.from));
        for (const n of m.result.nodes) {
            if (!["CallExpression", "OptionalCallExpression"].includes(n.type) || !callers.has(n.id)) continue;
            const args = m.kids(n, "arguments");
            const at = (i: number) =>
                args.slice(0, i + 1).some((a) => !a || a.type === "SpreadElement") ? null : args[i];
            if (params.some((p) => p && !at(p.idx))) continue;
            callers.delete(n.id);
            out.push({
                at: n.start,
                content: closeDelimiters(
                    content.map((x, i) => {
                        const a = params[i] ? at(params[i]!.idx)! : null;
                        if (!a) return x;
                        const st = staticString(m, a);
                        return st !== null ? { text: st } : { ...x, value: a.id };
                    })
                ),
            });
        }
        return out.length ? { sites: out, complete: !callers.size } : null;
    };
    /** The file operations of each module (by file), from the last analysis pass. */
    const operations = (g: Graph): Map<string, JsFileOperation[]> => {
        const out = new Map<string, (JsFileOperation & { key: number[] })[]>();
        for (const [node, o] of ops) {
            if (!g.nodes.has(node)) continue;
            const up = climb(o.ast);
            // A chdir anywhere before (or in any function: its call order is not known) moves relative paths.
            const moved = [...(chdirs.get(o.m.file) ?? [])].some((c) => climb(c).fn || c.start < o.ast.start);
            let content: Segment[] | undefined = o.fixed?.content;
            if (o.data) {
                const s = segments(o.m, o.data);
                if (s.some((x) => "text" in x)) content = s.filter((x) => !("text" in x) || x.text !== "");
            }
            const list = out.get(o.m.file) ?? [];
            const path =
                o.fixed?.path ?? (o.path ? toPath(o.m, desc(o.m, o.path), moved) : unknown("no path argument"));
            const base = { node, kind: o.kind, path, conditional: up.conditional, order: 0 };
            const sites = up.fn && content ? perSite(g, o.m, o.ast, content) : null;
            for (const x of sites?.sites ?? [])
                list.push({ ...base, content: x.content, key: [LAST, o.ast.start, x.at] });
            if (!sites?.complete) list.push({ ...base, content, key: [up.fn ? LAST : o.ast.start, o.ast.start] });
            out.set(o.m.file, list);
        }
        return new Map(
            [...out]
                .sort(([a], [b]) => (a < b ? -1 : 1))
                .map(([f, l]) => [
                    f,
                    l
                        .sort(
                            (a, b) =>
                                a.key[0] - b.key[0] ||
                                a.key[1] - b.key[1] ||
                                (a.key[2] ?? 0) - (b.key[2] ?? 0) ||
                                (a.node < b.node ? -1 : 1)
                        )
                        .map(({ key: _, ...x }, i) => ({ ...x, order: i })),
                ])
        );
    };
    return { models: reg, operations };
}

/**
 * The process summary of each parsed module run as an entry (`node f.js`, a shebang): the ProcessArgument /
 * EnvironmentEntry / StandardStream nodes of every module in its local import closure (process inputs belong to the
 * process, not the module: a helper's `process.env.X` binds where the entry is invoked). `shebangs`: entry files with a
 * node shebang (runnable directly).
 */
/** Each parsed module's local import closure: the files of the modules it imports, transitively (itself first, the
 * others sorted by Module id). The modules a process started at that entry loads. */
export function importClosures(js: JsAnalysis): Map<string, string[]> {
    const byId = new Map(js.modules.map((m) => [m.module, m.semantics]));
    const out = new Map<string, string[]>();
    for (const m of js.modules) {
        const seen = new Set<string>([m.module]);
        const queue = [m.semantics];
        while (queue.length)
            for (const s of queue.shift()!.imports.values())
                if (s.module && !seen.has(s.module.id)) {
                    seen.add(s.module.id);
                    queue.push(byId.get(s.module.id)!);
                }
        seen.delete(m.module);
        out.set(m.file, [m.file, ...[...seen].sort().map((id) => byId.get(id)!.file)]);
    }
    return out;
}

export function processSummaries(g: Graph, js: JsAnalysis, shebangs: ReadonlySet<string>): Map<string, Program> {
    const closures = importClosures(js);
    // The module's process nodes (node-models' declare: one per module file and key).
    const own = new Map<string, { type: string; key: string; id: string }[]>();
    for (const n of g.nodes.values()) {
        if (n.language !== "javascript" || !["ProcessArgument", "EnvironmentEntry", "StandardStream"].includes(n.type))
            continue;
        const p = g.props(n.id);
        const key = String(n.type === "ProcessArgument" ? p.index : n.type === "StandardStream" ? p.stream : n.name);
        const a = own.get(n.file!);
        if (a) a.push({ type: n.type, key, id: n.id });
        else own.set(n.file!, [{ type: n.type, key, id: n.id }]);
    }
    const out = new Map<string, Program>();
    const byFile = new Map(js.modules.map((m) => [m.file, m.module]));
    for (const m of js.modules) {
        const p: Program = { shebang: shebangs.has(m.file), argv: {}, env: {}, stdin: [], stdout: [] };
        const add = (r: Record<string, string[]>, k: string, id: string) => void (r[k] ??= []).push(id);
        // In Module id order, as before the closure helper existed (node ids per name keep their order).
        const files = [...closures.get(m.file)!].sort((a, b) => (byFile.get(a)! < byFile.get(b)! ? -1 : 1));
        for (const file of files)
            for (const x of own.get(file) ?? []) {
                if (x.type === "ProcessArgument") add(p.argv, x.key, x.id);
                else if (x.type === "EnvironmentEntry" && x.key !== "@") add(p.env, x.key, x.id);
                else if (x.key === "stdin") p.stdin.push(x.id);
                else if (x.key === "stdout") p.stdout.push(x.id);
            }
        out.set(m.file, p);
    }
    return out;
}
