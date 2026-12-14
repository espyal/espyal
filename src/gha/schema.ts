// Where expressions may appear in a workflow or action file, and which contexts and functions each position may use,
// read from GitHub's own schemas (the `workflow-v1.0` and `action-v1.0` definitions shipped in @actions/workflow-parser,
// the parser behind GitHub's Actions language services). The walk follows the YAML graph through YamlView and applies
// the same rules as the official template reader: a definition's `context` list is added to its parent's when the
// definition is entered as a property, loose value, loose key or sequence item type; a `one-of` choice does not add the
// alternative's own context.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { YamlView } from "../yaml/view.js";

type Prop = string | { type: string };
type Def = {
    context?: string[];
    mapping?: { properties?: Record<string, Prop>; "loose-key-type"?: string; "loose-value-type"?: string };
    sequence?: { "item-type": string };
    "one-of"?: string[];
    string?: object;
    boolean?: object;
    number?: object;
    null?: object;
};

const dir = dirname(fileURLToPath(import.meta.resolve("@actions/workflow-parser")));
const load = (file: string): Record<string, Def> => JSON.parse(readFileSync(join(dir, file), "utf8")).definitions;
/** The schema source, for the graph's metadata and the documentation. */
export const SCHEMA_SOURCE = `@actions/workflow-parser ${JSON.parse(readFileSync(join(dir, "..", "package.json"), "utf8")).version}`;

// The template schema's built-in definitions (template-schema.js).
const BUILTIN: Record<string, Def> = {
    null: { null: {} },
    boolean: { boolean: {} },
    number: { number: {} },
    string: { string: {} },
    sequence: { sequence: { "item-type": "any" } },
    mapping: { mapping: { "loose-key-type": "string", "loose-value-type": "any" } },
    any: { "one-of": ["null", "boolean", "number", "string", "sequence", "mapping"] },
};

export const SCHEMAS = {
    workflow: { defs: { ...BUILTIN, ...load("workflow-v1.0.min.json") }, root: "workflow-root" },
    action: { defs: { ...BUILTIN, ...load("action-v1.0.min.json") }, root: "action-root-strict" },
};

/** A scalar's position: its schema definition and the contexts (and `fn(min,max)` functions) allowed there. */
export type Field = { def: string; context: string[] };
export type Path = (string | number)[];

// shortcut: a cap on YAML nodes visited per document, so alias expansion ("billion laughs") cannot run away; raise it
// if a real workflow ever needs more.
const MAX_VISITS = 200_000;

/** Visit every scalar of the document rooted at `root` (keys too), with its path and Field. Returns false if capped. */
export function walkSchema(
    v: YamlView,
    root: string,
    kind: keyof typeof SCHEMAS,
    visit: (scalar: string, path: Path, field: Field, isKey: boolean) => void
): boolean {
    const { defs, root: rootDef } = SCHEMAS[kind];
    const typeOf = (p: Prop) => (typeof p === "string" ? p : p.type);
    const add = (ctx: string[], def: Def | undefined) =>
        def?.context
            ? [...ctx, ...def.context.filter((c) => !ctx.some((x) => x.toLowerCase() === c.toLowerCase()))]
            : ctx;
    // One-of alternatives, flattened, as the reader's getDefinitionsOfType does.
    const alternatives = (name: string, seen = new Set<string>()): string[] => {
        const d = defs[name];
        if (!d || seen.has(name)) return [];
        seen.add(name);
        return d["one-of"] ? d["one-of"].flatMap((a) => alternatives(a, seen)) : [name];
    };
    let visits = 0;
    const walk = (node: string, defName: string, ctx: string[], path: Path) => {
        if (++visits > MAX_VISITS) return;
        const alts = alternatives(defName);
        if (v.isScalar(node)) return visit(node, path, { def: defName, context: ctx }, false);
        if (v.isSeq(node)) {
            const seqDef = alts.map((a) => defs[a]).find((d) => d.sequence);
            v.items(node).forEach((item, i) => {
                const t = seqDef?.sequence?.["item-type"];
                if (t) walk(item, t, add(ctx, defs[t]), [...path, i]);
                else unknown(item, [...path, i]);
            });
            return;
        }
        if (!v.isMap(node)) return;
        const entries = v.entries(node);
        const maps = alts.map((a) => defs[a]).filter((d) => d.mapping);
        // The alternative whose properties (or loose keys) cover every key, else the first mapping alternative.
        const keys = entries.map((e) => e.key);
        const map =
            maps.find((d) =>
                keys.every((k) => k !== null && (d.mapping!.properties?.[k] || d.mapping!["loose-key-type"]))
            ) ?? maps[0];
        for (const e of entries) {
            if (e.keyNode && v.isScalar(e.keyNode))
                visit(e.keyNode, [...path, e.key ?? ""], { def: defName, context: map ? ctx : [] }, true);
            if (!e.value) continue;
            const p = e.key !== null ? map?.mapping?.properties?.[e.key] : undefined;
            const t = p ? typeOf(p) : map?.mapping?.["loose-value-type"];
            const childPath = [...path, e.key ?? ""];
            if (t) walk(e.value, t, add(ctx, defs[t]), childPath);
            else unknown(e.value, childPath);
        }
    };
    // A key the schema does not know: GitHub rejects the file; its scalars allow no expressions.
    const unknown = (node: string, path: Path) => walk(node, "unknown", [], path);
    walk(root, rootDef, add([], defs[rootDef]), []);
    return visits <= MAX_VISITS;
}

/** Split a Field's context list into named contexts (lower case) and function names (lower case). */
export function split(field: Field) {
    const contexts = new Set<string>();
    const functions = new Set<string>();
    for (const c of field.context) {
        const m = /^([a-zA-Z0-9_]+)\((\d+),(\d+|MAX)\)$/.exec(c);
        if (m) functions.add(m[1].toLowerCase());
        else contexts.add(c.toLowerCase());
    }
    return { contexts, functions };
}

/** Fields whose whole value is an expression even without `${{ }}` (the reader's if-condition conversion). */
export const isImplicit = (def: string) => /^(job|step|runs|snapshot)-if$/.test(def);
