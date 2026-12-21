// Evaluates `.esq` query modules inside the sandbox loadQueryPack() starts (node --permission, read-only access to the
// pack root). argv: <root> <file>...; prints one JSON line: [{file, value?, error?}], objects encoded as an identity
// graph so a selector shared by several rules stays one object. Adapted from TaintWire's src/pgq-child.ts (MIT, see
// THIRD_PARTY_NOTICES.md).
import { realpathSync } from "node:fs";
import * as nodeModule from "node:module";
import { sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [root, ...files] = process.argv.slice(2);
const inRoot = (path: string) => path.startsWith(root.endsWith(sep) ? root : root + sep);
const realpath = (path: string) => {
    try {
        return realpathSync(path);
    } catch {
        return ""; // missing, or outside the root (access denied): refused
    }
};

nodeModule.registerHooks({
    resolve(specifier, context, next) {
        let url: URL | undefined;
        try {
            url = new URL(specifier, context.parentURL);
        } catch {
            // a bare specifier (a package)
        }
        // realpath: the permission model follows symlinks out of the granted root, so a link must not lead there.
        if (url?.protocol !== "file:" || !url.pathname.endsWith(".esq") || !inRoot(realpath(fileURLToPath(url))))
            throw new Error(
                `esq: can't import "${specifier}": a .esq file may only import other .esq files in ${root}` +
                    ` (use "import type" for espyal/query types)`
            );
        return next(specifier, context);
    },
    load(url, context, next) {
        const { source } = next(url, { ...context, format: "module" });
        return { format: "module", source: nodeModule.stripTypeScriptTypes(String(source)), shortCircuit: true };
    },
});

// No I/O and no escape for query code: the permission model covers fs writes, reads outside the root, child processes,
// workers and addons; these cover the network globals and process controls. The environment is empty (loader).
const write = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);
const g = globalThis as Record<string, unknown>;
for (const k of ["fetch", "WebSocket", "EventSource", "XMLHttpRequest", "Request", "Response", "Headers", "navigator"])
    delete g[k];
const refuse = (k: string) => () => {
    throw new Error(`esq: process.${k} is not available to query modules`);
};
for (const k of ["exit", "reallyExit", "abort", "kill", "chdir", "dlopen", "binding", "_linkedBinding"])
    Object.defineProperty(process, k, { value: refuse(k) });
Object.defineProperty(process, "getBuiltinModule", { value: undefined });
// Query code's output goes to stderr, never into the result line.
console.log = console.info = console.debug = console.error;
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

/** JSON for any data value, keeping shared objects shared: objects become {"$o": i} into `objs`. */
const encode = (value: unknown) => {
    const ids = new Map<object, number>();
    const objs: unknown[] = [];
    const enc = (v: unknown, at: string): unknown => {
        if (v === null || ["string", "boolean"].includes(typeof v)) return v;
        if (typeof v === "number") {
            if (!Number.isFinite(v)) throw new Error(`${at}: ${v} isn't data`);
            return v;
        }
        if (v === undefined) return { $u: 1 };
        if (typeof v !== "object")
            throw new Error(`${at}: a ${typeof v} isn't data (rules must be plain objects, arrays, strings, numbers)`);
        if (ids.has(v)) return { $o: ids.get(v) };
        const proto = Object.getPrototypeOf(v);
        if (Array.isArray(v) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null)
            throw new Error(`${at}: only plain objects and arrays are allowed`);
        const i = objs.push(null) - 1;
        ids.set(v, i);
        objs[i] = Array.isArray(v)
            ? v.map((x, j) => enc(x, `${at}[${j}]`))
            : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x, `${at}.${k}`)]));
        return { $o: i };
    };
    return { root: enc(value, "default"), objs };
};

const results = [];
for (const file of files) {
    try {
        const mod = await import(pathToFileURL(file).href);
        results.push({ file, ...("default" in mod && { value: encode(mod.default) }) });
    } catch (e) {
        results.push({ file, error: e instanceof Error ? e.message : String(e) });
    }
}
// Exit once the line is flushed: a pipe write is async, and exiting early truncates big results.
write(JSON.stringify(results) + "\n", () => exit(0));
