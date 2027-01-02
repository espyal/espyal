// GitHub Actions expression frontend: finds `${{ }}` expressions in a YAML scalar's decoded value the way GitHub's
// template reader does, maps them back to source offsets, parses each with GitHub's own parser (@actions/expressions:
// Lexer + Parser only; the Evaluator is never used, so nothing is evaluated) and adds its native AST to the graph.
import { Lexer, Parser } from "@actions/expressions";
import {
    Binary,
    type Expr,
    ContextAccess,
    FunctionCall,
    Grouping,
    IndexAccess,
    Literal,
    Logical,
    Star,
    Unary,
} from "@actions/expressions/ast";
import { TokenType, type Token } from "@actions/expressions/lexer";
import { type Graph, type Loc } from "../graph.js";
import { nodeId } from "../schema.js";

export const EXPR_LANGUAGE = "github-actions-expression";

/** Every named context. The parser needs them declared; whether one is available is checked per field afterwards. */
export const CONTEXTS = [
    "github",
    "env",
    "vars",
    "secrets",
    "inputs",
    "steps",
    "needs",
    "jobs",
    "matrix",
    "strategy",
    "runner",
    "job",
];
// Functions that only some fields allow (the schema's `fn(min,max)` entries); the rest are always available.
const FIELD_FUNCTIONS = [
    { name: "always", minArgs: 0, maxArgs: 0 },
    { name: "success", minArgs: 0, maxArgs: Number.MAX_SAFE_INTEGER },
    { name: "failure", minArgs: 0, maxArgs: Number.MAX_SAFE_INTEGER },
    { name: "cancelled", minArgs: 0, maxArgs: 0 },
    { name: "hashFiles", minArgs: 1, maxArgs: 255 },
];
export const FIELD_FUNCTION_NAMES = new Set(FIELD_FUNCTIONS.map((f) => f.name.toLowerCase()));

/** A `${{ }}` occurrence in a decoded value: [start, end) including the delimiters, or an unclosed one (end -1). */
export type Found = { start: number; end: number };

/** GitHub's scan (template-reader parseScalar): `}}` closes an expression only outside a single-quoted string. */
export function scan(value: string): Found[] {
    const out: Found[] = [];
    let start = value.indexOf("${{");
    while (start >= 0) {
        let inString = false;
        let end = -1;
        for (let i = start + 3; i < value.length; i++) {
            if (value[i] === "'") inString = !inString;
            else if (!inString && value[i] === "}" && value[i - 1] === "}") {
                end = i + 1;
                break;
            }
        }
        out.push({ start, end });
        if (end < 0) break;
        start = value.indexOf("${{", end);
    }
    return out;
}

/** How a decoded span maps to source: `exact` (same text), `span` (exact bounds; YAML indentation, folding or escapes
 * inside differ) or `scalar` (no reliable mapping: the whole scalar's location is used instead). */
export type Precision = "exact" | "span" | "scalar";

/** Greedy alignment of each decoded character to its source offset (-1 where it came from an escape). */
export function align(value: string, raw: string): Int32Array {
    const m = new Int32Array(value.length).fill(-1);
    let r = 0;
    for (let d = 0; d < value.length; d++) {
        const k = raw.indexOf(value[d], r);
        if (k < 0) continue;
        m[d] = k;
        r = k + 1;
    }
    return m;
}

const squash = (s: string) => s.replace(/\s+/g, " ");

/** Source [start, end) (relative to the scalar's raw text) of decoded [s, e), with its precision. */
export function mapSpan(value: string, raw: string, m: Int32Array, s: number, e: number) {
    if (e <= s) return null;
    const a = m[s];
    const b = m[e - 1];
    if (a < 0 || b < a) return null;
    const text = raw.slice(a, b + 1);
    const want = value.slice(s, e);
    if (text === want) return { start: a, end: b + 1, precision: "exact" as Precision };
    if (squash(text) === squash(want)) return { start: a, end: b + 1, precision: "span" as Precision };
    return null;
}

export type Seg = { kind: "static"; name: string } | { kind: "star" } | { kind: "dynamic" };
/** A context reference: the outermost access node of a chain rooted at a named context, and its path. */
export type Reference = { node: string; context: string; segs: Seg[]; path: string };
export type Parsed = {
    root: string | null;
    references: Reference[];
    functions: { node: string; name: string }[];
    error: { message: string; offset: number | null } | null;
};

/**
 * Parse `text` (the expression between the delimiters, untrimmed) and add its AST under `exprId`. `at(i, j)` gives
 * the Loc of [i, j) of `text`. Node ids derive from `exprId` and the node's position in the tree.
 */
export function parseExpression(
    g: Graph,
    exprId: string,
    file: string,
    text: string,
    at: (i: number, j: number) => Loc
): Parsed {
    // GitHub's lexer counts a line break inside a string, but goes on counting columns from the line before it.
    const lineStarts = [0];
    for (let i = 0, inString = false; i < text.length; i++)
        if (text[i] === "'") inString = !inString;
        else if (text[i] === "\n") lineStarts.push(inString ? lineStarts.at(-1)! : i + 1);
    const off = (p: { line: number; column: number }) => (lineStarts[p.line] ?? 0) + p.column;
    let tree: Expr;
    try {
        if (!text.trim()) throw new Error("An expression was expected");
        tree = new Parser(new Lexer(text).lex().tokens, CONTEXTS, FIELD_FUNCTIONS).parse();
    } catch (e) {
        const pos = (e as { pos?: { line: number; column: number } }).pos;
        return {
            root: null,
            references: [],
            functions: [],
            error: { message: (e as Error).message.split("\n")[0], offset: pos ? off(pos) : null },
        };
    }

    // Punctuation the parser keeps no token for (`(`, `)`, `]`): the next/previous non-space character, if it is `ch`.
    const next = (i: number, ch: string) => {
        let j = i;
        while (j < text.length && /\s/.test(text[j])) j++;
        return text[j] === ch ? j + 1 : i;
    };
    const before = (i: number, ch: string) => {
        let j = i - 1;
        while (j >= 0 && /\s/.test(text[j])) j--;
        return text[j] === ch ? j : i;
    };
    const tok = (t: Token): [number, number] => [off(t.range.start), off(t.range.end)];
    const isMember = (e: Expr) => e instanceof Literal && e.token.type === TokenType.IDENTIFIER;
    const children = (e: Expr): [Expr, string, number][] =>
        e instanceof IndexAccess
            ? [
                  [e.expr, "expr", -1],
                  [e.index, "index", -1],
              ]
            : e instanceof FunctionCall || e instanceof Logical
              ? e.args.map((a, i) => [a, "args", i])
              : e instanceof Unary
                ? [[e.expr, "expr", -1]]
                : e instanceof Binary
                  ? [
                        [e.left, "left", -1],
                        [e.right, "right", -1],
                    ]
                  : e instanceof Grouping
                    ? [[e.group, "group", -1]]
                    : [];

    // [start, end) of a subtree in `text`. `from` is where a Star (which has no token) is searched from.
    const spans = new Map<Expr, [number, number]>();
    const extent = (e: Expr, from = 0): [number, number] => {
        let r: [number, number];
        if (e instanceof Literal) r = tok(e.token);
        else if (e instanceof ContextAccess) r = tok(e.name);
        else if (e instanceof Star) {
            const s = text.indexOf("*", from);
            r = [s, s + 1];
        } else if (e instanceof IndexAccess) {
            const [s, end] = extent(e.expr, from);
            const [is, ie] = extent(e.index, end);
            // `a.b` / `a.*` end at the member; `a[x]` / `a[*]` at the bracket.
            r = [s, isMember(e.index) || (e.index instanceof Star && before(is, "[") === is) ? ie : next(ie, "]")];
        } else if (e instanceof FunctionCall) {
            const [s, end] = tok(e.functionName);
            let last = next(end, "(");
            for (const a of e.args) last = extent(a, last)[1];
            r = [s, next(last, ")")];
        } else if (e instanceof Unary) r = [tok(e.operator)[0], extent(e.expr, from)[1]];
        else if (e instanceof Binary) {
            const [s, end] = extent(e.left, from);
            r = [s, extent(e.right, end)[1]];
        } else if (e instanceof Logical) {
            let last = from;
            let s = -1;
            for (const a of e.args) {
                const [as, ae] = extent(a, last);
                if (s < 0) s = as;
                last = ae;
            }
            r = [s, last];
        } else if (e instanceof Grouping) {
            const [s, end] = extent(e.group, from);
            r = [before(s, "("), next(end, ")")];
        } else throw new Error(`espyal: unknown expression node ${(e as object).constructor.name}`);
        spans.set(e, r);
        return r;
    };
    extent(tree);

    const ids = new Map<Expr, string>();
    const functions: { node: string; name: string }[] = [];
    const add = (e: Expr, path: string, parent: string | null, key: string, idx: number) => {
        const [s, end] = spans.get(e)!;
        const type = e.constructor.name;
        let extra: { name?: string | null; value?: string | null; props?: Record<string, unknown> } = {};
        if (e instanceof Literal) {
            const t = e.token.type;
            const kind =
                t === TokenType.NUMBER
                    ? "number"
                    : t === TokenType.TRUE || t === TokenType.FALSE
                      ? "boolean"
                      : t === TokenType.NULL
                        ? "null"
                        : "string";
            extra = {
                value: t === TokenType.NULL ? null : e.literal.coerceString(),
                props: { kind, lexeme: e.token.lexeme },
            };
        } else if (e instanceof ContextAccess) extra = { name: e.name.lexeme };
        else if (e instanceof IndexAccess)
            extra = { props: { syntax: e.index instanceof Star ? "star" : isMember(e.index) ? "dot" : "bracket" } };
        else if (e instanceof FunctionCall) extra = { name: e.functionName.lexeme };
        else if (e instanceof Unary || e instanceof Binary || e instanceof Logical) extra = { name: e.operator.lexeme };
        const id = g.addNode({
            id: nodeId(type, EXPR_LANGUAGE, exprId, path),
            layer: "ast",
            language: EXPR_LANGUAGE,
            type,
            file,
            loc: at(s, end),
            ...extra,
        });
        ids.set(e, id);
        if (parent) g.addEdge("SON", parent, id, { key, idx });
        if (e instanceof FunctionCall) functions.push({ node: id, name: e.functionName.lexeme });
        for (const [k, kk, i] of children(e)) add(k, `${path}/${kk}${i >= 0 ? `/${i}` : ""}`, id, kk, i);
        return id;
    };
    const root = add(tree, "r", null, "", -1);

    // References: maximal access chains that bottom out in a named context (`fromJSON(x).a` is not one).
    const chain = (e: Expr): { context: string; segs: Seg[] } | null => {
        if (e instanceof ContextAccess) return { context: e.name.lexeme.toLowerCase(), segs: [] };
        if (!(e instanceof IndexAccess)) return null;
        const c = chain(e.expr);
        if (!c) return null;
        const seg: Seg =
            e.index instanceof Star
                ? { kind: "star" }
                : e.index instanceof Literal && e.index.token.type !== TokenType.NULL
                  ? { kind: "static", name: e.index.literal.coerceString() }
                  : { kind: "dynamic" };
        return { context: c.context, segs: [...c.segs, seg] };
    };
    const references: Reference[] = [];
    const refs = (e: Expr) => {
        const c = chain(e);
        if (!c) return children(e).forEach(([k]) => refs(k));
        references.push({ node: ids.get(e)!, ...c, path: render(c.context, c.segs) });
        // A dynamic index is an expression of its own: `steps[matrix.id]` also reads `matrix.id`.
        for (let x: Expr = e; x instanceof IndexAccess; x = x.expr)
            if (!(x.index instanceof Literal) && !(x.index instanceof Star)) refs(x.index);
    };
    refs(tree);
    return { root, references, functions, error: null };
}

/** `steps.build.outputs['a b'].*` style rendering; `[?]` marks a dynamic index. */
export function render(context: string, segs: Seg[]) {
    return (
        context +
        segs
            .map((s) =>
                s.kind === "star"
                    ? ".*"
                    : s.kind === "dynamic"
                      ? "[?]"
                      : /^[A-Za-z_][\w-]*$/.test(s.name)
                        ? `.${s.name}`
                        : `['${s.name.replace(/'/g, "''")}']`
            )
            .join("")
    );
}
