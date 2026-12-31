// Structural validation of the rules a pack exported (after the sandbox returned them as data). Pure: no database
// (`checkCypher` in run.ts compiles the queries against one). Adapted from TaintWire's validatePgq (src/pgq.ts).
import { RELATIONS } from "../schema.js";
import {
    ANNOTATION_PARAMS,
    CERTAINTIES,
    END_KINDS,
    SEVERITIES,
    type EsqRule,
    type EsqSelector,
    type EsqRuleMeta,
} from "./api.js";

const ID = /^[A-Za-z0-9][\w.\-/]*$/;
const BOUNDS = ["maxDepth", "maxCallDepth", "maxStates", "maxFindings"];

// Strings, backtick names and comments, so `'$x'` or `'CREATE'` in a literal is not read as code.
const NOT_CODE = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
/** The `$name` parameters a Cypher query uses. */
export const cypherParams = (query: string): string[] => [
    ...new Set([...query.replace(NOT_CODE, " ").matchAll(/\$([A-Za-z_]\w*)/g)].map((m) => m[1])),
];

// A read-only LadybugDB handle still runs COPY … TO, LOAD FROM and EXPORT DATABASE, and CALL reaches table functions
// and settings; `scan`'s in-memory database is writable. Pack Cypher runs outside the sandbox, so only one read
// statement is allowed.
const FORBIDDEN =
    /(?<![.\w])(CREATE|MERGE|SET|DELETE|DETACH|REMOVE|DROP|ALTER|COPY|LOAD|EXPORT|IMPORT|ATTACH|USE|INSTALL|CALL|BEGIN|COMMIT|ROLLBACK|CHECKPOINT|PROJECT)(?!\w)/i;
const READ_START = /^\s*(MATCH|OPTIONAL\s+MATCH|WITH|UNWIND|RETURN)\b/i;

/** Whether an `EXISTS { … }` subquery assigns a named path (`p = (…)`): LadybugDB 0.21.2 evaluates such a subquery to
 * false when the path is used (verified: `WHERE ALL(hop IN rels(p) …)` inside EXISTS gives 0 rows where the same plain
 * MATCH gives 5). `code` has its strings and comments removed. */
function namedPathInExists(code: string): boolean {
    for (const m of code.matchAll(/\bEXISTS\s*\{/gi)) {
        let depth = 0;
        let end = m.index! + m[0].length - 1;
        for (; end < code.length; end++) {
            if (code[end] === "{") depth++;
            else if (code[end] === "}" && --depth === 0) break;
        }
        if (/(?<![.\w$])[A-Za-z_]\w*\s*=\s*\(/.test(code.slice(m.index!, end))) return true;
    }
    return false;
}

/** Why `query` is not a single read-only statement returning `columns`, or null. */
export function cypherProblem(query: string, columns: readonly string[] = ["id"]): string | null {
    const code = query.replace(NOT_CODE, " ");
    if (code.includes(";")) return "more than one statement (';')";
    const bad = FORBIDDEN.exec(code);
    if (bad) return `'${bad[1]}' is not allowed (queries are read-only)`;
    if (!READ_START.test(code)) return "must start with MATCH, OPTIONAL MATCH, WITH, UNWIND or RETURN";
    if (namedPathInExists(code))
        return "a named path inside EXISTS { } silently matches nothing in LadybugDB 0.21.2 (e.g. `p = (a)-[*]->(b) WHERE ALL(r IN rels(p) …)`); filter the relationships in the pattern instead: `-[:REL*1..n (r, n | WHERE …)]->`";
    // shortcut: a textual check of the last RETURN clause; the engine also checks each row's `id` when it runs.
    const ret = code.slice(code.search(/\bRETURN\b(?![\s\S]*\bRETURN\b)/i));
    const missing = columns.filter((c) => !new RegExp(`\\b${c}\\b`).test(ret));
    if (missing.length) return `must RETURN ${missing.join(", ")}`;
    return null;
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const strings = (x: unknown) => Array.isArray(x) && x.every((s) => typeof s === "string" && s.trim() !== "");
export const list = <T>(x: T | T[] | undefined): T[] => (x === undefined ? [] : Array.isArray(x) ? x : [x]);
export const queries = (s: EsqSelector): string[] => list(s.cypher);
/** The rules whose results a rule reads. */
export const inputs = (r: EsqRule): string[] => [
    ...new Set([...(r.after ?? []), ...("links" in r ? r.links.flatMap((l) => l.after) : [])]),
];

/** Problems with a list of rules (one file's or a whole pack's), as messages. Empty means valid. */
export function validateRules(input: unknown): string[] {
    const errors: string[] = [];
    const ids = new Set<string>();
    // Selectors already validated (shared between rules), apart for rules that bind `$flagged` (`after`) and others.
    const checked = { true: new Set<object>(), false: new Set<object>() };
    const selector = (
        s: unknown,
        at: string,
        path: object[],
        flagged: boolean,
        barrier = false,
        { fields = [] as string[], columns = ["id"] } = {}
    ) => {
        if (!isObj(s)) return void errors.push(`${at}: a selector must be an object`);
        if (path.includes(s)) return void errors.push(`${at}: selector 'uses' cycle`);
        if (barrier && (typeof s.reason !== "string" || !s.reason.trim()))
            errors.push(`${at}: a barrier needs a 'reason'`);
        if (checked[`${flagged}`].has(s)) return;
        checked[`${flagged}`].add(s);
        for (const k of Object.keys(s))
            if (!["cypher", "uses", ...(barrier ? ["reason"] : []), ...fields].includes(k))
                errors.push(`${at}: unknown selector field '${k}'`);
        const qs = list(s.cypher as unknown);
        if (!qs.length || !qs.every((q) => typeof q === "string" && q.trim()))
            errors.push(`${at}.cypher: one Cypher string or a non-empty list of them`);
        const uses = s.uses ?? {};
        if (!isObj(uses)) errors.push(`${at}.uses: an object of selectors`);
        const bound = [...(isObj(uses) ? Object.keys(uses) : []), ...(flagged ? ["flagged"] : [])];
        for (const q of qs) {
            if (typeof q !== "string") continue;
            const p = cypherProblem(q, columns);
            if (p) errors.push(`${at}.cypher: ${p}`);
            for (const name of cypherParams(q))
                if (!bound.includes(name))
                    errors.push(
                        `${at}.cypher: $${name} is not bound by 'uses'${name === "flagged" ? " ($flagged needs 'after')" : ""}`
                    );
        }
        if (isObj(uses))
            for (const [k, u] of Object.entries(uses)) selector(u, `${at}.uses.${k}`, [...path, s], flagged);
    };
    let flagged = false; // the rule being validated has `after`
    const selectors = (x: unknown, at: string, required: boolean, barrier = false) => {
        const all = list(x);
        if (required && !all.length) errors.push(`${at}: at least one selector`);
        all.forEach((s, i) => selector(s, `${at}[${i}]`, [], flagged, barrier));
    };
    const annotations = (x: unknown, at: string, allowed: readonly string[], columns: string[]) => {
        if (x === undefined) return;
        if (!strings(x)) return void errors.push(`${at}: a list of Cypher strings`);
        (x as string[]).forEach((q, i) => {
            const p = cypherProblem(q, columns);
            if (p) errors.push(`${at}[${i}]: ${p}`);
            for (const name of cypherParams(q))
                if (!allowed.includes(name))
                    errors.push(
                        `${at}[${i}]: $${name} is not a parameter here (${allowed.map((a) => `$${a}`).join(" ")})`
                    );
        });
    };
    const rules = Array.isArray(input) ? input : [input];
    rules.forEach((r, i) => {
        if (!isObj(r)) return void errors.push(`rule ${i}: a rule must be an object`);
        const at = typeof r.id === "string" ? r.id : `rule ${i}`;
        if (typeof r.id !== "string" || !ID.test(r.id)) errors.push(`${at}: 'id' must match ${ID}`);
        else if (ids.has(r.id)) errors.push(`${at}: duplicate rule id`);
        else ids.add(r.id);
        for (const k of ["name", "message", "description", "invariant", "remediation"])
            if (typeof r[k] !== "string" || !(r[k] as string).trim()) errors.push(`${at}: '${k}' is required`);
        if (!SEVERITIES.includes(r.severity as never))
            errors.push(`${at}: 'severity' must be ${SEVERITIES.join(" | ")}`);
        if (!strings(r.references) || !(r.references as string[]).length)
            errors.push(`${at}: 'references' must list at least one source`);
        for (const k of ["cwe", "taxonomy", "limitations", "tags", "ruleset"])
            if (r[k] !== undefined && !strings(r[k])) errors.push(`${at}: '${k}' must be a list of strings`);
        if (r.red !== undefined && typeof r.red !== "boolean") errors.push(`${at}: 'red' must be true or false`);
        if (r.context !== undefined && typeof r.context !== "string") errors.push(`${at}: 'context' must be a string`);
        if (r.requires !== undefined) {
            const q = r.requires;
            if (!isObj(q) || (q.nodeTypes !== undefined && !strings(q.nodeTypes)))
                errors.push(`${at}: 'requires' is {nodeTypes?, relationships?} of strings`);
            else if (q.relationships !== undefined)
                if (!strings(q.relationships)) errors.push(`${at}: 'requires.relationships' must be strings`);
                else
                    for (const x of q.relationships as string[])
                        if (!(RELATIONS as readonly string[]).includes(x))
                            errors.push(
                                `${at}: 'requires' names relationship '${x}', which graph schema does not have`
                            );
        }
        if (r.bounds !== undefined) {
            const b = r.bounds;
            if (!isObj(b)) errors.push(`${at}: 'bounds' must be an object`);
            else
                for (const [k, v] of Object.entries(b))
                    if (!BOUNDS.includes(k)) errors.push(`${at}: unknown bound '${k}'`);
                    else if (!Number.isInteger(v) || (v as number) < 1)
                        errors.push(`${at}: bound '${k}' must be a positive integer`);
        }
        flagged = r.after !== undefined;
        if (flagged && (!strings(r.after) || !(r.after as string[]).length))
            errors.push(`${at}: 'after' must list rule ids`);
        if (r.kind === "capability" || r.kind === "consequence") {
            for (const k of ["after", "match", "sources", "barriers", "interceptors", "exclusions", "bounds", "red"])
                if (r[k] !== undefined) errors.push(`${at}: '${k}' applies to graph and flow rules only`);
            if (r.kind === "consequence") {
                if (typeof r.target !== "string" || !ID.test(r.target)) errors.push(`${at}: 'target' must match ${ID}`);
                const all = list(r.sinks as unknown);
                if (!all.length) errors.push(`${at}.sinks: at least one selector`);
                all.forEach((s, j) => selector(s, `${at}.sinks[${j}]`, [], false, false, { columns: ["id", "job"] }));
            } else if (r.sinks !== undefined || r.target !== undefined)
                errors.push(`${at}: 'sinks' and 'target' apply to consequence rules only`);
            if (!Array.isArray(r.links) || !r.links.length) return void errors.push(`${at}: 'links' must list links`);
            return r.links.forEach((l, j) => {
                if (!strings(l?.after) || !l.after.length) errors.push(`${at}.links[${j}]: 'after' must list rule ids`);
                selector(l, `${at}.links[${j}]`, [], true, false, {
                    fields: ["after"],
                    columns: ["from", "id", "text"],
                });
            });
        }
        const kind = r.kind === "graph" || r.kind === "flow" ? r.kind : null;
        if (!kind) return void errors.push(`${at}: 'kind' must be graph, flow, capability or consequence`);
        for (const k of ["links", "target"])
            if (r[k] !== undefined) errors.push(`${at}: '${k}' applies to capability and consequence rules only`);
        annotations(r.interceptors, `${at}.interceptors`, ANNOTATION_PARAMS[kind], ["id", "kind", "text"]);
        annotations(r.exclusions, `${at}.exclusions`, ANNOTATION_PARAMS[kind], ["id"]);
        if (kind === "graph") {
            for (const k of ["sources", "sinks", "barriers", "unknowns", "accept", "summaries"])
                if (r[k] !== undefined) errors.push(`${at}: '${k}' applies to flow rules only`);
            return selectors(r.match, `${at}.match`, true);
        }
        if (r.match !== undefined) errors.push(`${at}: 'match' applies to graph rules only`);
        selectors(r.sources, `${at}.sources`, true);
        selectors(r.sinks, `${at}.sinks`, true);
        selectors(r.barriers, `${at}.barriers`, false, true);
        if (r.unknowns !== undefined)
            if (!strings(r.unknowns)) errors.push(`${at}: 'unknowns' must be a list of end kinds`);
            else
                for (const k of r.unknowns as string[])
                    if (!(END_KINDS as readonly string[]).includes(k)) errors.push(`${at}: unknown end kind '${k}'`);
        if (r.accept !== undefined && !CERTAINTIES.includes(r.accept as never))
            errors.push(`${at}: 'accept' must be ${CERTAINTIES.join(" | ")}`);
        if (r.summaries !== undefined && typeof r.summaries !== "boolean")
            errors.push(`${at}: 'summaries' must be a boolean`);
    });
    return errors;
}

/** Problems with the `after` chains of a whole pack's rules: unknown rule ids and cycles. */
export function validateChains(rules: EsqRule[]): string[] {
    const errors: string[] = [];
    const byId = new Map(rules.map((r) => [r.id, r]));
    for (const r of rules)
        for (const a of inputs(r)) {
            const k = byId.get(a)?.kind;
            if (!k) errors.push(`${r.id}: 'after' names unknown rule '${a}'`);
            else if (k === "consequence") errors.push(`${r.id}: 'after' names '${a}': nothing follows a consequence`);
            else if (k === "capability" && !("links" in r))
                errors.push(`${r.id}: 'after' names '${a}': a ${r.kind} rule cannot follow a capability`);
        }
    const state = new Map<string, "visiting" | "done">();
    const visit = (id: string, path: string[]) => {
        if (state.get(id) === "done" || !byId.has(id)) return;
        if (state.get(id) === "visiting")
            return void errors.push(`${id}: 'after' cycle ${[...path.slice(path.indexOf(id)), id].join(" -> ")}`);
        state.set(id, "visiting");
        for (const a of inputs(byId.get(id)!)) visit(a, [...path, id]);
        state.set(id, "done");
    };
    for (const r of [...rules].sort((a, b) => (a.id < b.id ? -1 : 1))) visit(r.id, []);
    return errors;
}

/** Every selector of a rule, by role (primary first). */
export function ruleSelectors(r: EsqRule): EsqSelector[] {
    if (r.kind === "graph") return list(r.match);
    if (r.kind === "capability") return r.links;
    if (r.kind === "consequence") return [...list(r.sinks), ...r.links];
    return [...list(r.sinks), ...list(r.sources), ...list(r.barriers ?? [])];
}

/** A rule's metadata, without queries, in a fixed key order. */
export function ruleMeta(r: EsqRule): EsqRuleMeta {
    const { id, name, kind, message, description, severity, invariant, remediation, references } = r;
    const opt = <K extends keyof EsqRule>(k: K) => (r[k] === undefined ? {} : { [k]: r[k] });
    return {
        id,
        name,
        kind,
        severity,
        message,
        description,
        invariant,
        remediation,
        references,
        ...opt("context"),
        ...opt("requires"),
        ...opt("limitations"),
        ...opt("cwe"),
        ...opt("taxonomy"),
        ...opt("tags"),
        ...opt("ruleset"),
        ...opt("red"),
        ...(inputs(r).length && { after: inputs(r) }),
        ...("target" in r && { target: r.target }),
    };
}
