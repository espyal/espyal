// Configuration files as one small tree with source offsets, whatever their format: YAML, JSON (with comments), TOML
// and INI. Read as data only; nothing in them is evaluated.
import { parseExpression } from "@babel/parser";
import { parseTOML } from "toml-eslint-parser";
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Document, type Node as YamlNode } from "yaml";
import { scalarText } from "../yaml/frontend.js";
import { decoded, type Src } from "./source.js";

export type Cfg = {
    start: number;
    end: number;
    map?: Map<string, Cfg>;
    seq?: Cfg[];
    value?: string | null; // a scalar, as text
    string?: true; // the scalar is a string, not a number, boolean or null
    key?: [number, number]; // where the entry's key is written
};
export type Format = "yaml" | "json" | "toml" | "ini";
export const formatOf = (path: string): Format | null =>
    /\.ya?ml$/i.test(path)
        ? "yaml"
        : /\.jsonc?$|\.lock$/i.test(path)
          ? "json"
          : /\.toml$|(^|\/)Pipfile$/i.test(path)
            ? "toml"
            : /\.(ini|cfg)$/i.test(path)
              ? "ini"
              : null;

/** The tree of `text`, or null when it does not parse. */
export function parseConfig(text: string, format: Format): Cfg | null {
    try {
        return { yaml, json, toml, ini }[format](text);
    } catch {
        return null;
    }
}

function yaml(text: string): Cfg | null {
    const doc = parseDocument(text, { prettyErrors: false, logLevel: "silent" });
    if (doc.errors.length || !doc.contents) return null;
    let budget = 200_000; // aliases can expand a small file without bound
    const visit = (n: YamlNode | null, doc: Document): Cfg => {
        if (--budget < 0) throw new Error("too many nodes");
        if (isAlias(n)) return visit((n.resolve(doc) as YamlNode | undefined) ?? null, doc);
        const [start, end] = n?.range ?? [0, 0];
        if (isMap(n)) {
            const map = new Map<string, Cfg>();
            for (const p of n.items) {
                const k = p.key as YamlNode | null;
                if (!isScalar(k)) continue;
                const v = visit(p.value as YamlNode | null, doc);
                // `<<: *base`: the merged keys, where the mapping does not set them itself.
                if (k.value === "<<") {
                    for (const m of v.seq ?? [v]) for (const [x, y] of m.map ?? []) if (!map.has(x)) map.set(x, y);
                } else map.set(String(k.value), { ...v, key: [k.range![0], k.range![1]] });
            }
            return { start, end, map };
        }
        if (isSeq(n)) return { start, end, seq: n.items.map((x) => visit(x as YamlNode, doc)) };
        const v = isScalar(n) ? n.value : null;
        return { start, end, value: scalarText(v), ...(typeof v === "string" ? { string: true as const } : {}) };
    };
    return visit(doc.contents as YamlNode, doc as unknown as Document);
}

type Json = { type: string; start: number; end: number; [k: string]: unknown };
function json(text: string): Cfg {
    const visit = (n: Json): Cfg => {
        const at = { start: n.start, end: n.end };
        if (n.type === "ObjectExpression") {
            const map = new Map<string, Cfg>();
            for (const p of n.properties as Json[]) {
                const k = p.key as Json | undefined;
                if (p.type !== "ObjectProperty" || !k) throw new Error("not JSON");
                map.set(String(k.value ?? k.name), { ...visit(p.value as Json), key: [k.start, k.end] });
            }
            return { ...at, map };
        }
        if (n.type === "ArrayExpression") return { ...at, seq: (n.elements as Json[]).map(visit) };
        if (n.type === "StringLiteral") return { ...at, value: String(n.value), string: true };
        if (n.type === "NumericLiteral" || n.type === "BooleanLiteral") return { ...at, value: String(n.value) };
        if (n.type === "NullLiteral" || n.type === "UnaryExpression") return { ...at, value: null };
        throw new Error("not JSON");
    };
    // The BOM is one character: parsed as a space, offsets do not move.
    return visit(parseExpression(text.replace(/^\uFEFF/, " ")) as unknown as Json);
}

type Toml = { type: string; range: [number, number]; [k: string]: unknown };
function toml(text: string): Cfg {
    const ast = parseTOML(text) as unknown as { body: [Toml] };
    const names = (k: Toml) => (k.keys as Toml[]).map((x) => [String(x.name ?? x.value), x.range] as const);
    const at = (n: Toml) => ({ start: n.range[0], end: n.range[1] });
    const step = (m: Cfg, name: string, n: Toml, key: readonly number[]): Cfg => {
        let next = m.map!.get(name);
        if (!next) m.map!.set(name, (next = { ...at(n), map: new Map(), key: [key[0], key[1]] }));
        return next.seq ? next.seq.at(-1)! : next;
    };
    const put = (into: Cfg, kv: Toml) => {
        const path = names(kv.key as Toml);
        const [last, range] = path.pop()!;
        const m = path.reduce((c, [name, r]) => step(c, name, kv, r), into);
        m.map?.set(last, { ...value(kv.value as Toml), key: [range[0], range[1]] });
    };
    const value = (n: Toml): Cfg => {
        if (n.type === "TOMLArray") return { ...at(n), seq: (n.elements as Toml[]).map(value) };
        if (n.type === "TOMLInlineTable") {
            const t: Cfg = { ...at(n), map: new Map() };
            for (const kv of n.body as Toml[]) put(t, kv);
            return t;
        }
        return { ...at(n), value: String(n.value), ...(n.kind === "string" ? { string: true as const } : {}) };
    };
    const root: Cfg = { start: 0, end: text.length, map: new Map() };
    for (const n of ast.body[0].body as Toml[]) {
        if (n.type !== "TOMLTable") {
            put(root, n);
            continue;
        }
        const path = names(n.key as Toml);
        let t = root;
        if (n.kind === "array") {
            const [last, range] = path.pop()!;
            const m = path.reduce((c, [name, r]) => step(c, name, n, r), root);
            const list = m.map!.get(last) ?? { ...at(n), seq: [], key: [range[0], range[1]] as [number, number] };
            m.map!.set(last, list);
            list.seq?.push((t = { ...at(n), map: new Map() }));
        } else t = path.reduce((c, [name, r]) => step(c, name, n, r), root);
        for (const kv of n.body as Toml[]) put(t, kv);
    }
    return root;
}

/** `[section]`, `key = value` and indented continuation lines (Python's configparser, as tox reads tox.ini). A value is
 * its source text; whole-line comments stay in it, for the reader of the lines. */
function ini(text: string): Cfg {
    const root: Cfg = { start: 0, end: text.length, map: new Map() };
    let section: Cfg | null = null;
    let open: Cfg | null = null;
    let at = 0;
    for (const line of text.split("\n")) {
        const start = at;
        at += line.length + 1;
        const end = start + line.trimEnd().length;
        const s = /^\[([^\]]+)\]/.exec(line);
        const kv = /^([^\s#;=:[][^=:]*?)\s*[=:]\s*/.exec(line);
        if (s) {
            section = { start, end, map: new Map(), key: [start, end] };
            root.map!.set(s[1].trim(), section);
            open = null;
        } else if (/^\s/.test(line) && line.trim() && open) {
            open.end = end;
            open.value = text.slice(open.start, end);
        } else if (kv && section) {
            open = {
                start: Math.min(start + kv[0].length, end),
                end,
                value: line.slice(kv[0].length).trimEnd(),
                string: true,
                key: [start, start + kv[1].length],
            };
            section.map!.set(kv[1].trim(), open);
        }
    }
    return root;
}

/** The value at a path of keys, or undefined. */
export const at = (c: Cfg | null | undefined, ...path: string[]): Cfg | undefined =>
    path.reduce<Cfg | undefined>((x, k) => x?.map?.get(k), c ?? undefined);
export const str = (c: Cfg | null | undefined): string | null => c?.value ?? null;
/** A string, or the strings of a list. */
export const strings = (c: Cfg | null | undefined): Cfg[] =>
    (c?.seq ?? (c ? [c] : [])).filter((x) => x.string && x.value != null);
export const code = (file: string, c: Cfg): Src => decoded(file, c.value ?? "", c.start, c.end);
