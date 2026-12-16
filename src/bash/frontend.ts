// Bash / POSIX shell frontend: the native AST of sh-syntax (mvdan/sh compiled to WASM; parsing only, nothing is run),
// node for node, as graph rows. Offsets are UTF-16 offsets into the parsed text; the caller maps them to the file
// (identity for a shell file, back through the YAML scalar for a `run:` script).
import { createRequire } from "node:module";
import {
    BinAritOperator,
    BinCmdOperator,
    BinTestOperator,
    CaseOperator,
    createSourceIndex,
    GlobOperator,
    LangVariant,
    parse,
    ParExpOperator,
    ProcOperator,
    RedirOperator,
    ShSyntaxError,
    UnAritOperator,
    UnTestOperator,
} from "sh-syntax/sync";
import type { Graph, Loc } from "../graph.js";
import type { Precision } from "../gha/expressions.js";
import { nodeId } from "../schema.js";

export const LANGUAGE = "bash";
export const SHELL_PARSER = `sh-syntax ${createRequire(import.meta.url)("sh-syntax/package.json").version}`;

export type Dialect = "bash" | "posix";
/** Parsed-text [start, end) -> its location in the file and how exact that is (see Precision). */
export type Mapper = (start: number, end: number) => { loc: Loc; precision: Precision };
/** An ingested AST node: offsets in the parsed text, its parent and the SON key/idx under it. */
export type ShellNode = {
    id: string;
    type: string;
    start: number;
    end: number;
    parent: ShellNode | null;
    key: string;
    idx: number;
    native: Record<string, unknown>;
};
export type ShellResult = {
    root: string | null;
    nodes: ShellNode[];
    error: { message: string; offset: number } | null;
};

type Native = Record<string, unknown> & { type: string; start: number; end: number };
const isNode = (v: unknown): v is Native =>
    typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
const isPos = (v: unknown): v is { offset: number; line: number } =>
    typeof v === "object" && v !== null && typeof (v as { offset?: unknown }).offset === "number" && !("type" in v);
// Operator enums per node type; value -> first name (the enums contain aliases, e.g. ClbOut / RdrClob).
const names = (e: object) => {
    const m = new Map<number, string>();
    for (const [k, v] of Object.entries(e)) if (!m.has(v as number)) m.set(v as number, k);
    return m;
};
const OPS: Record<string, Map<number, string>> = {
    Redirect: names(RedirOperator),
    BinaryCmd: names(BinCmdOperator),
    BinaryArithm: names(BinAritOperator),
    UnaryArithm: names(UnAritOperator),
    BinaryTest: names(BinTestOperator),
    UnaryTest: names(UnTestOperator),
    ParamExp: names(ParExpOperator),
    CaseItem: names(CaseOperator),
    ProcSubst: names(ProcOperator),
    ExtGlob: names(GlobOperator),
};

/**
 * `value` with every [start, end) span (a `${{ }}` expression) replaced by a placeholder word of the same length, so
 * offsets do not move: `_` characters, first `.` after `$` or an identifier character so it cannot extend a `$NAME`.
 */
export function mask(value: string, spans: { start: number; end: number }[]): string {
    let out = "";
    let at = 0;
    for (const { start, end } of spans) {
        out +=
            value.slice(at, start) + (/[$\w]/.test(value[start - 1] ?? "") ? "." : "_") + "_".repeat(end - start - 1);
        at = end;
    }
    return out + value.slice(at);
}

/** A Diagnostic about shell code, contained by the repository File of `file`. */
export function shellDiagnostic(
    g: Graph,
    file: string,
    key: string,
    loc: Loc,
    code: string,
    message: string,
    severity: "error" | "warning" | "info"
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
    g.addEdge("CONTAINS", nodeId("File", file), id);
}

/**
 * Parse `text` and add its AST to `g`: `owner -[CONTAINS]-> root` (and `parent -[SON]-> root` when given). Node ids:
 * `nodeId(type, "bash", rootKey, structuralPath)`. On a syntax error: no AST, a SHELL_SYNTAX Diagnostic and
 * `props.parseError` on the owner.
 */
export function ingestShell(
    g: Graph,
    o: {
        file: string;
        text: string;
        dialect: Dialect;
        rootKey: string;
        owner: string;
        parent?: { id: string; key: string; idx: number };
        map: Mapper;
    }
): ShellResult {
    const nodes: ShellNode[] = [];
    // Byte offsets -> UTF-16, from the very string parsed (a placeholder can be shorter in bytes than its expression).
    const u16 = createSourceIndex(o.text);
    let ast: Native;
    try {
        ast = parse(o.text, {
            keepComments: true,
            variant: o.dialect === "posix" ? LangVariant.LangPOSIX : LangVariant.LangBash,
        }) as unknown as Native;
    } catch (e) {
        // ParseError has a byte position; a dialect error (a ShSyntaxError) only a `line:col:` (bytes, 1-based) prefix;
        // RangeError is nesting deeper than the WASM stack.
        if (!(e instanceof ShSyntaxError) && !(e instanceof RangeError)) throw e;
        const p = (e as { pos?: { offset: number } }).pos;
        const lc = /^(\d+):(\d+): /.exec(e.message);
        const offset = p ? u16(p.offset) : lc ? lineCol(o.text, +lc[1], +lc[2] - 1) : 0;
        // The `line:col:` prefix is relative to the parsed text, not the file: the Diagnostic's location replaces it.
        const message =
            e instanceof RangeError ? "nesting too deep to parse" : (e as Error).message.slice(lc?.[0].length);
        const end = Math.min(offset + 1, o.text.length);
        shellDiagnostic(
            g,
            o.file,
            o.rootKey,
            o.map(Math.min(offset, end - 1), end).loc,
            "SHELL_SYNTAX",
            message,
            "error"
        );
        const n = g.nodes.get(o.owner)!;
        n.props = JSON.stringify({ ...(n.props ? JSON.parse(n.props) : {}), parseError: message });
        return { root: null, nodes, error: { message, offset } };
    }

    // A heredoc body (sh-syntax: its Word and last part) ends after the closing delimiter line: cut at that line.
    const bodyEnd = (r: Record<string, unknown>, start: number, end: number) => {
        const w = r.word as Native | null;
        const delim = w ? o.text.slice(u16(w.start), u16(w.end)).replace(/['"\\]/g, "") : null;
        const at = Math.max(o.text.lastIndexOf("\n", end - 1) + 1, start);
        const line = o.text.slice(at, end);
        const ok = delim !== null && (r.op === RedirOperator.DashHdoc ? line.replace(/^\t+/, "") : line) === delim;
        return { at: ok ? at : end, exact: ok };
    };
    const visit = (
        n: Native,
        path: string,
        parent: ShellNode | null,
        key: string,
        idx: number,
        cut?: { at: number; exact: boolean }
    ) => {
        if (key === "hdoc" && parent?.type === "Redirect") cut = bodyEnd(parent.native, u16(n.start), u16(n.end));
        const start = Math.min(u16(n.start), cut?.at ?? Infinity);
        const end = Math.min(u16(n.end), cut?.at ?? Infinity);
        const { loc, precision } = o.map(start, end);
        const props: Record<string, unknown> = {
            precision: cut && !cut.exact ? "span" : precision === "exact" ? undefined : precision,
            dialect: parent ? undefined : o.dialect,
        };
        const self: ShellNode = {
            id: nodeId(n.type, LANGUAGE, o.rootKey, path),
            type: n.type,
            start,
            end,
            parent,
            key,
            idx,
            native: n,
        };
        nodes.push(self);
        const kids: [Native, string, number][] = [];
        // Fields: child nodes -> SON (wrapper objects under ParamExp flattened as `exp.word`), token positions ->
        // mapped file offsets (dropped when absent, line 0, or not mappable), the rest -> props.
        const fields = (obj: Record<string, unknown>, prefix: string) => {
            for (const [k, v] of Object.entries(obj)) {
                if (k === "type" || k === "start" || k === "end") continue;
                const kk = prefix + k;
                if (Array.isArray(v)) v.forEach((c, i) => isNode(c) && kids.push([c, kk, i]));
                else if (isNode(v)) kids.push([v, kk, -1]);
                else if (isPos(v)) {
                    // A position is its token's first character, except `valueEnd` (one past the last).
                    const at = Math.min(u16(v.offset), cut?.at ?? Infinity);
                    const end = k === "valueEnd";
                    const m =
                        v.line > 0 && (end ? at > 0 : at < o.text.length)
                            ? o.map(end ? at - 1 : at, end ? at : at + 1)
                            : null;
                    if (m && m.precision !== "scalar") props[kk] = end ? m.loc.endOffset : m.loc.startOffset;
                } else if (typeof v === "object" && v !== null) fields(v as Record<string, unknown>, kk + ".");
                else {
                    props[kk] = v;
                    if (k === "op" && OPS[n.type]) props[`${kk}Name`] = OPS[n.type].get(v as number);
                }
            }
        };
        fields(n, "");
        const value = n.type === "Comment" ? n.text : n.type === "Lit" || n.type === "SglQuoted" ? n.value : null;
        delete props.text;
        if (value !== null) delete props.value;
        g.addNode({
            id: self.id,
            layer: "ast",
            language: LANGUAGE,
            type: n.type,
            file: o.file,
            loc,
            value: value === null ? null : String(value),
            props,
        });
        if (parent) g.addEdge("SON", parent.id, self.id, { key, idx });
        for (const [c, k, i] of kids) visit(c, `${path}/${k}${i >= 0 ? `/${i}` : ""}`, self, k, i, cut);
    };
    visit(ast, "r", null, "", -1);
    const root = nodes[0].id;
    g.addEdge("CONTAINS", o.owner, root);
    if (o.parent) g.addEdge("SON", o.parent.id, root, { key: o.parent.key, idx: o.parent.idx });
    return { root, nodes, error: null };
}

/** UTF-16 offset of a 1-based line and 0-based byte column. */
function lineCol(text: string, line: number, byteCol: number): number {
    let at = 0;
    for (let l = 1; l < line && at >= 0; l++) at = text.indexOf("\n", at) + 1 || -1;
    if (at < 0) return 0;
    const lineText = text.slice(at);
    let bytes = 0;
    let i = 0;
    while (i < lineText.length && bytes < byteCol) {
        const cp = lineText.codePointAt(i)!;
        bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        i += cp > 0xffff ? 2 : 1;
    }
    return at + i;
}

export type Quoting = "unquoted" | "double" | "single" | "ansi-c" | "heredoc" | "heredoc-quoted" | "comment";
export type Context =
    | "command-name"
    | "argument"
    | "assignment"
    | "redirect-target"
    | "heredoc-body"
    | "case-pattern"
    | "arithmetic"
    | "other";
/** Characters (or lines) of an interpolated value that would change shell syntax in each quoting context. */
export const BREAKOUT: Record<Quoting, string[]> = {
    unquoted: ["whitespace", "newline", ";", "&", "|", "<", ">", "(", ")", "$", "`", '"', "'", "\\", "*", "?", "["],
    double: ['"', "$", "`", "\\"],
    single: ["'"],
    "ansi-c": ["'", "\\"],
    heredoc: ["$", "`", "\\", "delimiter-line"],
    "heredoc-quoted": ["delimiter-line"],
    comment: ["newline"],
};
const ARITHMETIC = new Set([
    "ArithmExp",
    "ArithmCmd",
    "BinaryArithm",
    "UnaryArithm",
    "ParenArithm",
    "FlagsArithm",
    "CallArithm",
    "CStyleLoop",
    "LetClause",
]);

/**
 * Where text at [start, end) of the parsed text sits: the smallest AST node covering it (by search, not descent: a
 * heredoc body can extend past its parent's range), its quoting and its syntactic context.
 */
export function placement(nodes: ShellNode[], start: number, end: number) {
    let node: ShellNode | null = null;
    for (const n of nodes)
        if (n.start <= start && end <= n.end && (!node || n.end - n.start <= node.end - node.start)) node = n;
    if (!node) return null;
    let quoting: Quoting = "unquoted";
    for (let n: ShellNode | null = node; n; n = n.parent) {
        if (n.type === "Comment") quoting = "comment";
        else if (n.type === "SglQuoted") quoting = n.native.dollar ? "ansi-c" : "single";
        else if (n.type === "DblQuoted") quoting = "double";
        else if (n.parent?.type === "Redirect" && n.key === "hdoc") {
            const word = n.parent.native.word as { parts?: { type: string; value?: string }[] } | null;
            const quoted = word?.parts?.some((p) => p.type !== "Lit" || String(p.value).includes("\\"));
            quoting = quoted ? "heredoc-quoted" : "heredoc";
        } else if (!["CmdSubst", "ProcSubst", "ArithmExp"].includes(n.type)) continue;
        break; // the innermost quoting construct decides; a command or arithmetic substitution starts unquoted again
    }
    let context: Context = "other";
    for (let n: ShellNode | null = node; n?.parent && n.type !== "Comment"; n = n.parent) {
        const p = n.parent;
        if (p.type === "CallExpr" && n.key === "args") context = n.idx === 0 ? "command-name" : "argument";
        else if (p.type === "Assign") context = "assignment";
        else if (p.type === "Redirect") context = n.key === "hdoc" ? "heredoc-body" : "redirect-target";
        else if (p.type === "CaseItem" && n.key === "patterns") context = "case-pattern";
        else if (ARITHMETIC.has(p.type) || (p.type === "ParamExp" && /^(index|slice\.)/.test(n.key)))
            context = "arithmetic";
        else if (p.type !== "Stmt" && p.type !== "File") continue;
        break;
    }
    return { node, quoting, context, breakout: BREAKOUT[quoting] };
}

/** A shell file's dialect: from its shebang, else its `.sh` / `.bash` extension; null when it is not a shell file. */
export function shellFile(
    path: string,
    text: string
): { shell: string | null; dialect: Dialect | null; dialectFrom: "shebang" | "extension" } | null {
    const m = SHEBANG.exec(text);
    if (m)
        return {
            shell: m[1],
            dialect: m[1] === "bash" ? "bash" : POSIX.has(m[1]) ? "posix" : null,
            dialectFrom: "shebang",
        };
    if (!SHELL_EXT.test(path)) return null;
    // Another interpreter's shebang on a .sh file: not parsed as shell.
    if (text.startsWith("#!")) return { shell: /^#!\s*(\S*)/.exec(text)![1], dialect: null, dialectFrom: "shebang" };
    return { shell: null, dialect: "bash", dialectFrom: "extension" };
}
export const SHELL_EXT = /\.(sh|bash)$/i;
export const SHEBANG = /^#![ \t]*(?:\/usr\/bin\/env[ \t]+)?(?:\S*\/)?(bash|sh|dash|ash|ksh|zsh)(?=\s|$)/;
const POSIX = new Set(["sh", "dash", "ash"]);
