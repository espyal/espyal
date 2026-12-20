// Module specifier resolution for IMPORTS (Phase 6). Nothing is read from disk: resolution runs over the repository
// snapshot (its paths and the texts of its package.json files), never leaves it and never looks into node_modules.
// Rules (Node.js v24 docs, phase6-js-runtime.md J10; N = nodejs/node v24.x @ 48eb0a95, doc/api/):
//   - `node:` and builtin names: external (modules.md 513-557: builtins win over files);
//   - require() of `./`, `../`, `/`: LOAD_AS_FILE (X, X.js, X.json, X.node; modules.md 369-380), then
//     LOAD_AS_DIRECTORY (X/package.json "main" probed as a file, then as a directory index; else X/index.js|json|node;
//     modules.md 382-401);
//   - import / export-from / import(): relative and absolute specifiers name the file exactly, no extension or index
//     probing (esm.md 150-194; import() always uses the ESM loader, modules.md 101-102);
//   - require() of a specifier ending in `/`, `.` or `..`: LOAD_AS_DIRECTORY only;
//   - bare specifiers: the importing file's own package when its nearest package.json has that name and "exports"
//     (self-reference, modules.md 463-472, packages.md 860+), through "exports" (conditions matched in key order,
//     packages.md 656-720); any other package lives in node_modules, never read: external (a repository package of
//     the same name is only a `candidate` on the IMPORTS edge, not a binding);
//   - a resolved file that is not a parsed JavaScript module (JSON data, a native addon, an unparsed file): the
//     repository File, with the reason.
import { builtinModules } from "node:module";
import { posix } from "node:path";

export type ImportKind = "esm" | "require" | "dynamic-import" | "reexport";
export type ResolvedFrom = "exact" | "extension" | "index" | "package-main" | "package-exports";
/** Where a specifier leads: a parsed module (its repository File node id), another repository file (by path, with why
 * it is not followed as code), something outside the repository (a package or a Node builtin, by specifier), or
 * nothing, with the reason. */
export type Resolution =
    | { module: string; resolvedFrom?: ResolvedFrom }
    | { file: string; resolvedFrom: ResolvedFrom; reason: string }
    | { external: string; candidate?: string[] } // candidate: repository directories with a package of that name
    | { unresolved: string };
/** `fromFile`: repository-relative path of the importing module. Must not read outside the repository snapshot. */
export type Resolver = (fromFile: string, specifier: string, kind: ImportKind) => Resolution;

const BUILTINS = new Set(builtinModules);

/**
 * The default resolver over the repository's parsed JavaScript files (`files`: repository-relative path -> File node
 * id). Relative (`./`, `../`) and absolute specifiers: exact path match only (no extension or index probing);
 * leaving the repository is unresolved. `node:` and builtin names, and bare package names: external (no node_modules
 * lookup, ever). buildGraph uses nodeResolver.
 */
export function defaultResolver(files: ReadonlyMap<string, string>): Resolver {
    return (fromFile, specifier) => {
        if (specifier.startsWith("node:") || BUILTINS.has(specifier)) return { external: specifier };
        if (!/^\.{0,2}\//.test(specifier)) return { external: specifier };
        if (specifier.startsWith("/")) return { unresolved: "absolute path (outside the repository)" };
        const path = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
        if (path.startsWith("../") || path === "..") return { unresolved: "outside the repository" };
        const id = files.get(path);
        return id ? { module: id, resolvedFrom: "exact" } : { unresolved: `no parsed JavaScript file ${path}` };
    };
}

type Pkg = { dir: string; json: Record<string, unknown> };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Node.js resolution over the repository snapshot. `files`: JavaScript files (path -> File node id; parsed or not);
 * `paths`: every repository file; `packages`: package.json path -> text (in the snapshot, not under node_modules).
 */
export function nodeResolver(
    files: ReadonlyMap<string, string>,
    paths: ReadonlySet<string>,
    packages: ReadonlyMap<string, string>
): Resolver {
    const byId = new Map([...files].map(([p, id]) => [id, p]));
    const pkgs = new Map<string, Pkg>(); // directory -> parsed package.json (malformed ones skipped: Node fails too)
    for (const [p, text] of packages) {
        try {
            const json: unknown = JSON.parse(text);
            if (isObj(json)) pkgs.set(posix.dirname(p), { dir: posix.dirname(p), json });
        } catch {
            // not JSON: Node throws when it reads it; nothing to resolve through
        }
    }
    const found = (path: string, from: ResolvedFrom): Resolution => {
        const id = files.get(path);
        if (id) return { module: id, resolvedFrom: from };
        const ext = posix.extname(path);
        const reason =
            ext === ".json"
                ? "JSON data (its value is the file's content, not analysed as code)"
                : ext === ".node"
                  ? "native addon (compiled code, not analysed)"
                  : "not a JavaScript file Espyal parses";
        return { file: path, resolvedFrom: from, reason };
    };
    const inside = (p: string) => p !== ".." && !p.startsWith("../") && !p.startsWith("/");
    /** LOAD_AS_FILE then LOAD_AS_DIRECTORY (require). */
    const asFile = (x: string): Resolution | null => {
        if (paths.has(x)) return found(x, "exact");
        for (const e of [".js", ".json", ".node"]) if (paths.has(x + e)) return found(x + e, "extension");
        return null;
    };
    const asIndex = (x: string, from: ResolvedFrom): Resolution | null => {
        for (const e of ["index.js", "index.json", "index.node"]) {
            const p = x === "." ? e : `${x}/${e}`;
            if (paths.has(p)) return found(p, from);
        }
        return null;
    };
    const asDirectory = (x: string): Resolution | null => {
        const main = pkgs.get(x)?.json.main;
        if (typeof main === "string" && main) {
            const m = posix.normalize(posix.join(x, main));
            if (!inside(m)) return { unresolved: `package.json main ${main} leaves the repository` };
            const r = asFile(m) ?? asIndex(m, "package-main");
            if (r) return "module" in r || "file" in r ? { ...r, resolvedFrom: "package-main" } : r;
            // modules.md 397: a missing main falls back (deprecated) to the directory's index.
        }
        return asIndex(x, "index");
    };
    const require = (x: string): Resolution | null => asFile(x) ?? asDirectory(x);

    /** A package's "exports" target for `sub` ("." or "./x") under `conditions`, null when not exported. */
    const exportsTarget = (exp: unknown, sub: string, conditions: string[]): string | null => {
        const pick = (v: unknown, star?: string): string | null => {
            if (typeof v === "string") return star === undefined ? v : v.replaceAll("*", star);
            if (Array.isArray(v)) {
                for (const x of v) {
                    const r = pick(x, star);
                    if (r) return r;
                }
                return null;
            }
            if (!isObj(v)) return null; // null: explicitly not exported
            // Conditions in the object's key order: the first one matching wins (packages.md 656-720).
            for (const [k, x] of Object.entries(v)) if (conditions.includes(k)) return pick(x, star);
            return null;
        };
        const subpaths = isObj(exp) && Object.keys(exp).some((k) => k.startsWith("."));
        if (!subpaths) return sub === "." ? pick(exp) : null;
        const map = exp as Record<string, unknown>;
        if (Object.hasOwn(map, sub)) return pick(map[sub]);
        // One `*` pattern key (`./lib/*`): the longest matching prefix wins.
        let best: [string, string] | null = null;
        for (const k of Object.keys(map)) {
            const i = k.indexOf("*");
            if (i < 0 || k.indexOf("*", i + 1) >= 0) continue;
            const [pre, post] = [k.slice(0, i), k.slice(i + 1)];
            if (sub.startsWith(pre) && sub.endsWith(post) && sub.length >= pre.length + post.length)
                if (!best || pre.length > best[0].length) best = [pre, k];
        }
        if (!best) return null;
        const k = best[1];
        const i = k.indexOf("*");
        return pick(map[k], sub.slice(i, sub.length - (k.length - i - 1)));
    };
    /** The package of a self-reference, through its "exports" (exact targets, no probing). */
    const fromPackage = (p: Pkg, sub: string, kind: ImportKind): Resolution => {
        const name = String(p.json.name);
        // J10: require matches ["node", "require", "module-sync"], import ["node", "import", "module-sync"], and
        // "default" always (packages.md 656-720).
        const conds = ["node", kind === "require" ? "require" : "import", "module-sync", "default"];
        const t = exportsTarget(p.json.exports, sub, conds);
        if (t === null) return { unresolved: `${name}: ${sub} is not exported (package.json exports)` };
        if (!t.startsWith("./")) return { unresolved: `${name}: exports target ${t} is not a relative path` };
        const path = posix.normalize(posix.join(p.dir, t));
        if (!inside(path) || !(path + "/").startsWith(p.dir === "." ? "" : `${p.dir}/`))
            return { unresolved: `${name}: exports target ${t} leaves the package` };
        return paths.has(path)
            ? { ...found(path, "package-exports"), resolvedFrom: "package-exports" }
            : { unresolved: `${name}: exports target ${path} is not in the repository` };
    };

    return (fromFile, specifier, kind) => {
        if (specifier.startsWith("node:") || BUILTINS.has(specifier)) return { external: specifier };
        if (specifier.startsWith("#")) return { unresolved: "package.json imports (#) are not modelled" };
        if (/^(\.{1,2}(\/|$)|\/)/.test(specifier)) {
            if (specifier.startsWith("/")) return { unresolved: "absolute path (outside the repository)" };
            // normalize keeps a trailing slash ("sub/", "./"): the directory itself.
            const x = posix.normalize(posix.join(posix.dirname(fromFile), specifier)).replace(/(.)\/$/, "$1");
            if (!inside(x)) return { unresolved: "path leaves the repository" };
            // A specifier ending in `/`, `.` or `..` names a directory: Node skips LOAD_AS_FILE (Module._findPath's
            // trailingSlash, lib/internal/modules/cjs/loader.js; modules.md 392-401 LOAD_AS_DIRECTORY).
            const dir = /(^|\/)\.{0,2}$/.test(specifier);
            if (kind === "require")
                return (dir ? asDirectory(x) : require(x)) ?? { unresolved: `no file for ${x} in the repository` };
            // ESM: exactly the named file (esm.md 150-194).
            if (paths.has(x)) return found(x, "exact");
            const probed = require(x);
            const would =
                probed && "module" in probed
                    ? byId.get(probed.module)
                    : probed && "file" in probed
                      ? probed.file
                      : null;
            return {
                unresolved: would
                    ? `ESM requires the full path (no extension or index lookup; require() would load ${would})`
                    : `no parsed JavaScript file ${x}`,
            };
        }
        // A bare specifier: `name` or `@scope/name`, then the subpath.
        const parts = specifier.split("/");
        const n = specifier.startsWith("@") ? 2 : 1;
        const name = parts.slice(0, n).join("/");
        const sub = parts.length > n ? `./${parts.slice(n).join("/")}` : ".";
        // Self-reference: the nearest package.json, when it has this name and "exports" (modules.md 463-472).
        for (let d = posix.dirname(fromFile); ; d = posix.dirname(d)) {
            const p = pkgs.get(d);
            if (p) {
                if (p.json.name === name && p.json.exports !== undefined) return fromPackage(p, sub, kind);
                break;
            }
            if (d === ".") break;
        }
        // Any other package is found in node_modules (LOAD_NODE_MODULES, modules.md 403-422), which is never read: it
        // is external even when a repository directory has a package.json of that name (a fixture, vendored code, a
        // workspace package whose link Espyal does not see): such a directory is only noted as a candidate.
        const candidate = [...pkgs.values()]
            .filter((p) => p.json.name === name)
            .map((p) => p.dir)
            .sort();
        return candidate.length ? { external: specifier, candidate } : { external: specifier };
    };
}
