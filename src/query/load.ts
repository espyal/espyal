// Query packs: finding one (only where the operator said), checking its compatibility, and evaluating its `.esq`
// modules in a sandboxed child process. The sandbox and the identity-preserving transport are adapted from TaintWire's
// src/pgq-load.ts (MIT, see THIRD_PARTY_NOTICES.md).
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "../schema.js";
import { QUERY_API, type EsqRule } from "./api.js";
import { validateChains, validateRules } from "./validate.js";

// child.ts when run from source (tests), which Node >= 22.18 strips natively.
const CHILD = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "child.ts" : "child.js", import.meta.url));

/** A query pack that cannot be used: none found, incompatible, or invalid. The CLI exits 2. */
export class QueryPackError extends Error {
    readonly exitCode = 2;
}

/** What the pack's package.json declares. */
export type PackManifest = { name: string; version: string; queryApi: unknown; graphSchema: unknown };

export type QueryPack = {
    /** Real path of the pack root (the directory with its package.json). */
    root: string;
    manifest: PackManifest;
    /** Rules of the files without errors, in file order. */
    rules: EsqRule[];
    /** Problems, as `file: message`. A file with any problem contributes no rules. */
    errors: string[];
};

const NO_PACK =
    "no query pack: pass --queries <dir>, set ESPYAL_QUERIES, or install espyal-queries next to espyal (nothing is downloaded)";

/**
 * The query pack root to use: `explicit` (`--queries`), else `ESPYAL_QUERIES`, else an `espyal-queries` package
 * resolvable from espyal's own install location (never from the current directory or a scanned repository). With
 * `scanned`, a pack whose real path is inside that repository is refused: an analysed repository never supplies code.
 */
export function resolvePack(explicit?: string, scanned?: string, env = process.env): string {
    let root = explicit ?? env.ESPYAL_QUERIES;
    if (!root)
        try {
            root = dirname(createRequire(import.meta.url).resolve("espyal-queries/package.json"));
        } catch {
            throw new QueryPackError(NO_PACK);
        }
    if (!existsSync(root) || !statSync(root).isDirectory())
        throw new QueryPackError(`${root}: not a directory. ${NO_PACK}`);
    const real = realpathSync(root);
    if (scanned) {
        const repo = realpathSync(scanned);
        if (real === repo || real.startsWith(repo.endsWith(sep) ? repo : repo + sep))
            throw new QueryPackError(
                `refusing query pack ${root}: it is inside the scanned repository ${scanned} (query modules never come from analysed content)`
            );
    }
    return real;
}

/** The pack's manifest, read as JSON (never executed), and its compatibility with this engine. */
export function readManifest(root: string): PackManifest {
    const file = join(root, "package.json");
    if (!existsSync(file)) throw new QueryPackError(`${root} has no package.json: not a query pack. ${NO_PACK}`);
    let pkg: Record<string, unknown>;
    try {
        pkg = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
        throw new QueryPackError(`${file}: ${(e as Error).message}`);
    }
    const decl = (pkg.espyal ?? {}) as Record<string, unknown>;
    const m: PackManifest = {
        name: String(pkg.name ?? "(unnamed)"),
        version: String(pkg.version ?? "(no version)"),
        queryApi: decl.queryApi,
        graphSchema: decl.graphSchema,
    };
    const schemas = Array.isArray(m.graphSchema) ? (m.graphSchema as unknown[]) : [];
    if (m.queryApi !== QUERY_API || !schemas.includes(SCHEMA_VERSION))
        throw new QueryPackError(
            `query pack ${m.name}@${m.version} declares queryApi ${JSON.stringify(m.queryApi ?? null)} and graphSchema ${JSON.stringify(m.graphSchema ?? null)}; ` +
                `this espyal provides queryApi ${QUERY_API} and graph schema ${SCHEMA_VERSION}. ` +
                `Use a pack release for query API ${QUERY_API} / graph schema ${SCHEMA_VERSION} (package.json "espyal": {"queryApi": ${QUERY_API}, "graphSchema": [${SCHEMA_VERSION}]})`
        );
    return m;
}

/** Every `.esq` file under `dir`, sorted (symlinks not followed). */
function esqFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".esq"))
        .map((e) => join(e.parentPath, e.name))
        .sort();
}

type Encoded = { root: unknown; objs: unknown[] };
const decode = ({ root, objs }: Encoded): unknown => {
    const built = new Map<number, unknown>();
    const dec = (v: unknown): unknown => {
        if (!v || typeof v !== "object") return v;
        if ("$u" in v) return undefined;
        const i = (v as { $o: number }).$o;
        if (built.has(i)) return built.get(i);
        const raw = objs[i];
        if (Array.isArray(raw)) {
            const a: unknown[] = [];
            built.set(i, a);
            for (const x of raw) a.push(dec(x));
            return a;
        }
        const o: Record<string, unknown> = {};
        built.set(i, o);
        for (const [k, x] of Object.entries(raw as object))
            if (!(x && typeof x === "object" && "$u" in x)) o[k] = dec(x);
        return o;
    };
    return dec(root);
};

/**
 * Load the query pack at `root`: check its manifest, then evaluate every `.esq` file under `rules/` (they import
 * `lib/` modules as they need) in a child Node process under the permission model. The child reads only the pack root,
 * imports only `.esq` files there, has no network globals, no environment and no process controls, at most 256 MB of
 * heap and `timeoutMs`. Each file's `export default` is a rule or a list of rules; data only.
 */
export async function loadQueryPack(
    root: string,
    { timeoutMs = 30_000 }: { timeoutMs?: number } = {}
): Promise<QueryPack> {
    const base = realpathSync(resolve(root));
    const manifest = readManifest(base);
    const files = esqFiles(join(base, "rules"));
    if (!files.length)
        throw new QueryPackError(`query pack ${manifest.name}@${manifest.version} has no rules/**/*.esq`);
    const args = [
        "--permission",
        `--allow-fs-read=${base}`,
        `--allow-fs-read=${CHILD}`,
        "--max-old-space-size=256",
        "--disable-warning=ExperimentalWarning",
        CHILD,
        base,
        ...files,
    ];
    // shortcut: on Node 22/24 the permission model does not cover the network; the child removes fetch & co and the
    // import hook blocks node: builtins. On Node >= 25, --permission without --allow-net blocks it outright.
    const stdout = await new Promise<string>((ok, fail) =>
        execFile(
            process.execPath,
            args,
            { timeout: timeoutMs, maxBuffer: 256 * 2 ** 20, env: {} },
            (err, out, errOut) =>
                err
                    ? fail(
                          new QueryPackError(
                              `query pack ${manifest.name}@${manifest.version}: evaluation failed${err.killed ? ` (killed after ${timeoutMs} ms)` : ""}: ${err.message}\n${errOut}`.trim()
                          )
                      )
                    : ok(out)
        )
    );
    let results: { file: string; value?: Encoded; error?: string }[];
    try {
        results = JSON.parse(stdout.trim().split("\n").pop()!);
    } catch {
        throw new QueryPackError(`query pack ${manifest.name}@${manifest.version}: the sandbox returned no result`);
    }
    const rules: EsqRule[] = [];
    const errors: string[] = [];
    const owner = new Map<string, string>();
    for (const { file: abs, value, error } of results) {
        const file = relative(base, abs);
        if (error) {
            errors.push(`${file}: ${error}`);
            continue;
        }
        if (!value) continue; // a library
        const decoded = decode(value);
        const fileRules = (Array.isArray(decoded) ? decoded : [decoded]) as EsqRule[];
        const problems = validateRules(fileRules);
        for (const r of fileRules) {
            if (typeof r?.id !== "string") continue;
            if (owner.has(r.id)) problems.push(`${r.id}: rule id already used in ${owner.get(r.id)}`);
            else owner.set(r.id, file);
        }
        if (problems.length) errors.push(...problems.map((p) => `${file}: ${p}`));
        else rules.push(...fileRules);
    }
    errors.push(...validateChains(rules));
    return { root: base, manifest, rules, errors };
}

/** The rules `--rules` selects (comma-separated rule set names and rule ids; all rules without a selection) as
 * `report`, and the rules to run: those plus their `after` rules, transitively. */
export function selectRules(rules: EsqRule[], selection?: string): { rules: EsqRule[]; report: string[] } {
    if (!selection) return { rules, report: rules.map((r) => r.id) };
    const want = selection
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const unknown = want.filter((w) => !rules.some((r) => r.id === w || r.ruleset?.includes(w)));
    if (unknown.length) throw new Error(`--rules: no rule or rule set named ${unknown.join(", ")}`);
    const report = rules.filter((r) => want.some((w) => r.id === w || r.ruleset?.includes(w))).map((r) => r.id);
    const run = new Set<string>();
    const add = (id: string) => {
        if (run.has(id)) return;
        run.add(id);
        for (const a of rules.find((r) => r.id === id)?.after ?? []) add(a);
    };
    report.forEach(add);
    return { rules: rules.filter((r) => run.has(r.id)), report };
}
