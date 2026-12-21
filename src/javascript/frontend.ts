// JavaScript frontend: the native AST of @babel/parser (parsing only, nothing is run), node for node, as graph rows.
// Offsets are Babel's UTF-16 offsets; lines and columns come from Espyal's locator, as for every other file.
import { posix } from "node:path";
import { parse, type ParseError } from "@babel/parser";
import { locator, type Graph, type Loc } from "../graph.js";
import { nodeId } from "../schema.js";
import type { Precision } from "../gha/expressions.js";

export const LANGUAGE = "javascript";
export { JS_PARSER } from "./version.js";

/** Larger files (typically bundled `dist/` code) get a File node and a JS_NOT_PARSED Diagnostic, no AST. */
export const MAX_JS_FILE = 2 ** 20;
// Node.js decides by these exact (case-sensitive) extensions: https://nodejs.org/docs/latest-v22.x/api/packages.html
export const JS_EXT = /\.(js|mjs|cjs)$/;
export const NODE_SHEBANG = /^#![ \t]*(?:\/usr\/bin\/env[ \t]+(?:-S[ \t]+)?)?(?:\S*\/)?(node|nodejs)(?=\s|$)/;

/** A JavaScript file: `.js` / `.mjs` / `.cjs`, or extensionless with a node shebang. */
export const isJsFile = (path: string, text: string) =>
    JS_EXT.test(path) || (!posix.extname(posix.basename(path)) && NODE_SHEBANG.test(text));

/** How a file is parsed: `module`, `commonjs` (Babel's script goal inside Node's CommonJS wrapper, where a top-level
 * `return` is legal) or `unambiguous` (module if it has ESM syntax, else commonjs). */
export type SourceType = "module" | "commonjs" | "unambiguous";
export type SourceTypeDecision = {
    sourceType: SourceType;
    sourceTypeFrom: "extension" | "package.json" | "default";
    packageJson?: string;
};

/**
 * Node.js 22's module-system rules (https://nodejs.org/docs/latest-v22.x/api/packages.html#determining-module-system):
 * `.mjs` is ESM, `.cjs` CommonJS; `.js` and extensionless files follow the `"type"` of the nearest package.json, and
 * without one Node detects ESM syntax (detect-module, on by default since 22.12), which Babel's "unambiguous" mirrors.
 * `packages`: repository-relative path -> text of the package.json files in the repository snapshot (only those are
 * read: the search never leaves the repository).
 */
export function sourceTypeOf(path: string, packages: ReadonlyMap<string, string>): SourceTypeDecision {
    if (path.endsWith(".mjs")) return { sourceType: "module", sourceTypeFrom: "extension" };
    if (path.endsWith(".cjs")) return { sourceType: "commonjs", sourceTypeFrom: "extension" };
    for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
        const pj = dir === "." ? "package.json" : `${dir}/package.json`;
        const text = packages.get(pj);
        if (text !== undefined) {
            let type: unknown;
            try {
                type = (JSON.parse(text) as { type?: unknown } | null)?.type;
            } catch {
                type = undefined; // malformed: Node fails to load it; nothing to decide from
            }
            if (type === "module") return { sourceType: "module", sourceTypeFrom: "package.json", packageJson: pj };
            if (type === "commonjs") return { sourceType: "commonjs", sourceTypeFrom: "package.json", packageJson: pj };
            // The nearest package.json ends the search even without "type" (Node does not look further up).
            return { sourceType: "unambiguous", sourceTypeFrom: "default", packageJson: pj };
        }
        if (dir === ".") return { sourceType: "unambiguous", sourceTypeFrom: "default" };
    }
}

/** A Babel node as parsed: `type`, UTF-16 `start`/`end`, and its native fields. */
export type BabelNode = Record<string, unknown> & { type: string; start: number; end: number };
/** An ingested AST node: offsets in the file, its parent and the SON key/idx under it, and the native Babel node. */
export type JsNode = {
    id: string;
    type: string;
    start: number;
    end: number;
    parent: JsNode | null;
    key: string;
    idx: number;
    native: BabelNode;
};
export type JsFileResult = {
    /** The repository path; for embedded code (Phase 7) its owner's id, so every module-keyed map and id stays apart
     * per script (buildGraph gives the rows the YAML file's path last). */
    file: string;
    /** The repository File node (for embedded code: the File of the YAML document holding it). */
    fileId: string;
    decision: SourceTypeDecision;
    /** Code embedded in a YAML scalar (actions/github-script), when this is not a repository file. */
    embedded?: EmbeddedCode;
    /** The Program row, or null when not parsed (fatal error or too large). */
    root: string | null;
    /** Every AST node in pre-order (parents before children, children in field order); nodes[0] is the Program. */
    nodes: JsNode[];
    /** Comment rows, in source order. */
    comments: JsNode[];
    /** Recovered syntax errors (the AST is kept) or the fatal one (no AST). */
    errors: { message: string; offset: number; reasonCode: string | null }[];
    fatal: boolean;
    notParsed: string | null;
};

const locOf = (n: Loc): Loc => ({
    startOffset: n.startOffset,
    endOffset: n.endOffset,
    line: n.line,
    col: n.col,
    endLine: n.endLine,
    endCol: n.endCol,
});
const isNode = (v: unknown): v is BabelNode =>
    typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
// Positions and bookkeeping: locations are columns of the row, `extra` contributes `parenthesized` only.
const SKIP = new Set(["type", "start", "end", "loc", "range", "extra", "errors", "comments", "tokens"]);

/** A Diagnostic about a JavaScript file, contained by its repository File. */
function jsDiagnostic(
    g: Graph,
    file: string,
    key: string,
    loc: Loc,
    code: string,
    message: string,
    severity: string,
    container = nodeId("File", file)
) {
    const id = g.addNode({
        id: nodeId("Diagnostic", LANGUAGE, file, key, code),
        layer: "diagnostic",
        language: LANGUAGE,
        type: "Diagnostic",
        file,
        loc,
        name: code,
        value: message,
        props: { severity },
    });
    g.addEdge("CONTAINS", container, id);
}

/**
 * Add the repository File of a JavaScript source (`repo -[CONTAINS {idx}]-> File`) and, when it is at most 1 MiB, its
 * AST: `File -[CONTAINS]-> Program`, `parent -[SON {key, idx}]-> child` for every Babel node, comments as
 * `File -[CONTAINS {key: "comment", idx}]-> CommentLine|CommentBlock`. Ids: `nodeId(type, "javascript", file,
 * structuralPath)`. Syntax errors: JS_SYNTAX Diagnostics; a fatal one leaves no AST and sets `props.parseError`.
 */
export function ingestJavaScript(
    g: Graph,
    s: { path: string; text: string },
    o: { repo: string; idx: number; packages: ReadonlyMap<string, string> }
): JsFileResult {
    const { path: file, text } = s;
    const loc = locator(text);
    const decision = sourceTypeOf(file, o.packages);
    const bytes = Buffer.byteLength(text, "utf8");
    const notParsed = bytes > MAX_JS_FILE ? `larger than ${MAX_JS_FILE} bytes (${bytes} bytes)` : null;
    const fileId = g.addNode({
        id: nodeId("File", file),
        layer: "repository",
        language: LANGUAGE,
        type: "File",
        file,
        loc: loc(0, text.length),
        name: file,
        props: { ...decision, notParsed },
    });
    g.addEdge("CONTAINS", o.repo, fileId, { idx: o.idx });
    const out: JsFileResult = {
        file,
        fileId,
        decision,
        root: null,
        nodes: [],
        comments: [],
        errors: [],
        fatal: false,
        notParsed,
    };
    // A located error: one character at its offset (the last one at end of input).
    const at = (offset: number) => {
        const end = Math.min(offset + 1, text.length);
        return loc(Math.max(Math.min(offset, end - 1), 0), end);
    };
    if (notParsed) {
        jsDiagnostic(
            g,
            file,
            file,
            loc(0, (text + "\n").indexOf("\n")),
            "JS_NOT_PARSED",
            `JavaScript file not parsed: ${notParsed}`,
            "info"
        );
        return out;
    }
    let ast: ReturnType<typeof parse>;
    try {
        ast = parseJs(text, decision.sourceType);
    } catch (e) {
        if (!(e instanceof SyntaxError) && !(e instanceof RangeError)) throw e;
        if (e instanceof RangeError) {
            // The parser recursed deeper than the JavaScript stack: valid code may nest that deep (I8), so this is a
            // limit of the parser, not a syntax error. Like a too large file: File node, no AST.
            out.notParsed = "nesting deeper than the parser supports (its recursion exceeded the stack)";
            const n = g.nodes.get(fileId)!;
            n.props = JSON.stringify({ ...JSON.parse(n.props!), notParsed: out.notParsed });
            jsDiagnostic(
                g,
                file,
                file,
                loc(0, (text + "\n").indexOf("\n")),
                "JS_NOT_PARSED",
                `JavaScript file not parsed: ${out.notParsed}`,
                "info"
            );
            return out;
        }
        // A SyntaxError carries Babel's `pos`.
        const err = e as ParseError;
        const message = strip(err.message);
        const offset = err.pos ?? 0;
        out.errors.push({ message, offset, reasonCode: reason(err) });
        out.fatal = true;
        jsDiagnostic(g, file, file, at(offset), "JS_SYNTAX", message, "error");
        const n = g.nodes.get(fileId)!;
        n.props = JSON.stringify({ ...JSON.parse(n.props!), parseError: message });
        return out;
    }
    ast.errors.forEach((err, i) => {
        const message = strip(err.message);
        out.errors.push({ message, offset: err.pos, reasonCode: reason(err) });
        jsDiagnostic(g, file, `${file}#${i}`, at(err.pos), "JS_SYNTAX", message, "error");
    });

    walk(g, ast, out, (st, en) => ({ loc: loc(st, en) }), fileId);
    return out;
}

/** JavaScript embedded in a YAML scalar (Phase 7: actions/github-script v9.0.0): parsed with the frontend's parser
 * as one module per scalar, its rows located in the YAML file. Filled in by semantics and data flow too. */
export type EmbeddedCode = {
    owner: string; // the YAML scalar holding the code (ids and module-keyed state are keyed by it)
    path: string; // the YAML file
    format: "github-script";
    parameters: { name: string; binding: string }[]; // the wrapper's parameters in order, declared on the module (GS2)
    props: Record<string, unknown>; // Module props (wrapper version, summary provenance, how the ref matched)
    spans: { start: number; end: number }[]; // `${{ }}` sites, masked in the parsed text (GS8, R10)
    sites: Map<number, string>; // span index -> its Interpolation node
    returns: Set<string>; // values the top-level body returns (data flow)
    completes: boolean; // the top-level body can complete without a return (data flow)
};

/**
 * Parse embedded code (`text`: the scalar's value with every `${{ }}` masked by a same-length placeholder) as the
 * body of an async function (GS1: Babel's script goal, `return` and `await` at top level, errors recovered, no
 * plugins). Rows as ingestJavaScript's, ids `nodeId(type, "javascript", owner, structuralPath)`, located through
 * `map` (props.precision when not exact); `owner -[SON {key: "script"}]-> Program`; Diagnostics in the YAML File. Each
 * site becomes an Interpolation DERIVED_FROM the AST node it lands in, with its placement.
 */
export function ingestEmbedded(
    g: Graph,
    o: { text: string; fileId: string; map: Locate; embedded: Omit<EmbeddedCode, "sites" | "returns" | "completes"> }
): JsFileResult {
    const e: EmbeddedCode = { ...o.embedded, sites: new Map(), returns: new Set(), completes: true };
    const out: JsFileResult = {
        file: e.owner,
        fileId: o.fileId,
        decision: { sourceType: "commonjs", sourceTypeFrom: "default" },
        embedded: e,
        root: null,
        nodes: [],
        comments: [],
        errors: [],
        fatal: false,
        notParsed: null,
    };
    const at = (offset: number) => {
        const end = Math.min(offset + 1, o.text.length);
        return o.map(Math.max(Math.min(offset, end - 1), 0), end).loc;
    };
    const diag = (key: string, offset: number, code: string, message: string, severity: string) =>
        jsDiagnostic(g, e.owner, key, at(offset), code, message, severity, o.fileId);
    let ast: ReturnType<typeof parse>;
    try {
        ast = parse(o.text, {
            sourceType: "script",
            allowReturnOutsideFunction: true,
            allowAwaitOutsideFunction: true,
            errorRecovery: true,
            attachComment: false,
            ranges: false,
            tokens: false,
            locations: false,
            plugins: [],
        });
    } catch (err) {
        if (!(err instanceof SyntaxError) && !(err instanceof RangeError)) throw err;
        if (err instanceof RangeError) {
            out.notParsed = "nesting deeper than the parser supports (its recursion exceeded the stack)";
            diag(e.owner, 0, "JS_NOT_PARSED", `JavaScript not parsed: ${out.notParsed}`, "info");
            return out;
        }
        const pe = err as ParseError;
        const message = strip(pe.message);
        out.errors.push({ message, offset: pe.pos ?? 0, reasonCode: reason(pe) });
        out.fatal = true;
        diag(e.owner, pe.pos ?? 0, "JS_SYNTAX", message, "error");
        return out;
    }
    ast.errors.forEach((err, i) => {
        const message = strip(err.message);
        out.errors.push({ message, offset: err.pos, reasonCode: reason(err) });
        diag(`${e.owner}#${i}`, err.pos, "JS_SYNTAX", message, "error");
    });
    walk(g, ast, out, o.map, e.owner);
    g.addEdge("SON", e.owner, out.root!, { key: "script", idx: -1 });
    const places = placements(out, e.spans);
    e.spans.forEach((sp, i) => {
        const p = places[i];
        if (!p) return;
        const ph = o.map(sp.start, sp.end);
        const id = g.addNode({
            id: nodeId("Interpolation", LANGUAGE, e.owner, i),
            layer: "semantic",
            language: LANGUAGE,
            type: "Interpolation",
            file: e.owner,
            loc: locOf(g.node(p.node.id)),
            props: {
                placement: p.placement,
                index: i,
                // The placeholder's own location (the `${{ }}` text), within the node it is derived from.
                placeholder: ph.precision === "scalar" ? undefined : [ph.loc.startOffset, ph.loc.endOffset],
                placeholderPrecision: precisionOf(ph),
                precision: g.props(p.node.id).precision,
                denotes:
                    "source text: the expression's value is spliced into the script before it is parsed, not a runtime variable",
                source: "summary",
                model: e.props.model,
                rule: ["GS8", "R10"],
            },
        });
        g.addEdge("DERIVED_FROM", id, p.node.id);
        e.sites.set(i, id);
    });
    return out;
}

/** Per site, the innermost AST node or comment holding it in the parsed text, and what the text is there: a string,
 * template text, a regular expression, a comment, or code (anything else: an identifier, an operator position). One
 * pass over the nodes, each visiting the sites it holds (spans are sorted and disjoint): sites × depth, not sites ×
 * nodes. */
function placements(r: JsFileResult, spans: readonly Span[]) {
    const best: (JsNode | null)[] = spans.map(() => null);
    for (const n of [...r.nodes, ...r.comments])
        for (let i = firstEndingAfter(spans, n.start); i < spans.length && spans[i].end <= n.end; i++) {
            const b = best[i];
            if (n.start <= spans[i].start && (!b || n.end - n.start <= b.end - b.start)) best[i] = n;
        }
    const kind: Record<string, string> = {
        StringLiteral: "string",
        DirectiveLiteral: "string",
        TemplateElement: "template",
        RegExpLiteral: "regexp",
        CommentLine: "comment",
        CommentBlock: "comment",
    };
    return best.map((node) => (node ? { node, placement: kind[node.type] ?? "code" } : null));
}

type Span = { start: number; end: number };
/** The first of the sorted, disjoint `spans` ending after `offset` (binary search). */
function firstEndingAfter(spans: readonly Span[], offset: number) {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (spans[mid].end <= offset) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}
/** The index of the first `${{ }}` site overlapping [start, end) of embedded code, else -1. */
export function siteAt(spans: readonly Span[], start: number, end: number) {
    const i = firstEndingAfter(spans, start);
    return i < spans.length && spans[i].start < end ? i : -1;
}

export type Locate = (start: number, end: number) => { loc: Loc; precision?: Precision };
const precisionOf = (x: { precision?: Precision }) =>
    x.precision && x.precision !== "exact" ? x.precision : undefined;

/** The AST rows of a parse (pre-order, SON edges, comments); `owner` CONTAINS the Program (and the comments) of a
 * repository file; embedded code hangs under its YAML scalar instead (ingestEmbedded). */
function walk(g: Graph, ast: ReturnType<typeof parse>, out: JsFileResult, locate: Locate, owner: string) {
    const file = out.file;
    // Iterative pre-order walk: minified code nests deeper than the JS stack allows recursion.
    const stack: [BabelNode, string, JsNode | null, string, number][] = [
        [ast.program as unknown as BabelNode, "p", null, "", -1],
    ];
    while (stack.length) {
        const [n, path, parent, key, idx] = stack.pop()!;
        const self: JsNode = {
            id: nodeId(n.type, LANGUAGE, file, path),
            type: n.type,
            start: n.start,
            end: n.end,
            parent,
            key,
            idx,
            native: n,
        };
        out.nodes.push(self);
        const kids: [BabelNode, string, number][] = [];
        const props: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(n)) {
            if (SKIP.has(k)) continue;
            if (Array.isArray(v)) v.forEach((c, i) => isNode(c) && kids.push([c, k, i]));
            else if (isNode(v)) kids.push([v, k, -1]);
            else if (k === "name" || k === "value" || v === null || typeof v === "object") continue;
            else props[k] = typeof v === "bigint" ? String(v) : v;
        }
        const extra = n.extra as { raw?: string; parenthesized?: boolean } | undefined;
        props.parenthesized = extra?.parenthesized;
        let value: unknown = n.value;
        if (n.type === "RegExpLiteral") {
            value = n.pattern;
            delete props.pattern;
        } else if (n.type === "TemplateElement") {
            const v = n.value as { raw: string; cooked: string | null };
            value = v.cooked; // null for an invalid escape in a tagged template
            props.raw = v.raw;
        }
        const at = locate(n.start, n.end);
        if (at.precision && at.precision !== "exact") props.precision = at.precision;
        g.addNode({
            id: self.id,
            layer: "ast",
            language: LANGUAGE,
            type: n.type,
            file,
            loc: at.loc,
            name: typeof n.name === "string" ? n.name : (extra?.raw ?? null),
            value: value === null || value === undefined || typeof value === "object" ? null : String(value),
            props,
        });
        if (parent) g.addEdge("SON", parent.id, self.id, { key, idx });
        for (let i = kids.length - 1; i >= 0; i--) {
            const [c, k, j] = kids[i];
            stack.push([c, `${path}/${k}${j >= 0 ? `/${j}` : ""}`, self, k, j]);
        }
    }
    out.root = out.nodes[0].id;
    if (!out.embedded) g.addEdge("CONTAINS", owner, out.root);
    (ast.comments ?? []).forEach((c, i) => {
        const n = c as unknown as BabelNode & { value: string };
        const id = g.addNode({
            id: nodeId(n.type, LANGUAGE, file, `c/${i}`),
            layer: "ast",
            language: LANGUAGE,
            type: n.type,
            file,
            loc: locate(n.start, n.end).loc,
            value: n.value,
            props: { precision: precisionOf(locate(n.start, n.end)) },
        });
        g.addEdge("CONTAINS", out.embedded ? out.root! : owner, id, { key: "comment", idx: i });
        out.comments.push({
            id,
            type: n.type,
            start: n.start,
            end: n.end,
            parent: null,
            key: "comment",
            idx: i,
            native: n,
        });
    });
}

/** Parse with the contract's options: no plugins (no JSX / TypeScript), comments kept apart, errors recovered. */
function parseJs(text: string, sourceType: SourceType) {
    const run = (st: "module" | "commonjs" | "unambiguous") =>
        parse(text, {
            sourceType: st,
            errorRecovery: true,
            attachComment: false,
            ranges: false,
            tokens: false,
            locations: false, // lines/columns come from Espyal's locator
            plugins: [],
        });
    const ast = run(sourceType);
    // Without ESM syntax Node runs the file as CommonJS (detect-module): parse it as such (a top-level `return`).
    return sourceType === "unambiguous" && ast.program.sourceType === "script" ? run("commonjs") : ast;
}

// Babel appends ` (line:col)` to messages; the Diagnostic's location replaces it.
const strip = (m: string) => m.replace(/ \(\d+:\d+\)$/, "");
const reason = (e: ParseError | null) => ((e as { reasonCode?: string } | null)?.reasonCode ?? null) as string | null;
