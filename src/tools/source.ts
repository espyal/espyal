// Text of a configured script with the source offset of every character, so that code assembled from several places of a
// configuration file (a list of commands, a recipe with its variables expanded) keeps locations in that file.
import { align } from "../gha/expressions.js";
import type { Mapper } from "../bash/frontend.js";
import type { Loc } from "../graph.js";

/** A computed part of the text, a placeholder word at [start, end): `env`, the value of the environment variable `name`;
 * `param`, of the tool parameter `name`; neither, a value Espyal does not know. */
export type Hole = { start: number; end: number; name: string | null; from: "env" | "param" | null };
/** `at[i]`: source offset of character i, or -1 for text that is not in the file. */
export type Src = { text: string; at: number[]; holes: Hole[] };

export const EMPTY: Src = { text: "", at: [], holes: [] };
/** Text that is not in the file, standing for source [start, end) when given (an expanded variable). */
export const made = (text: string, start = -1, end = -1): Src => ({
    text,
    at: Array.from(text, (_, i) => (start < 0 ? -1 : i === 0 ? start : i === text.length - 1 ? end - 1 : -1)),
    holes: [],
});
/** Source text [start, end) as it is. */
export const verbatim = (file: string, start: number, end: number): Src => ({
    text: file.slice(start, end),
    at: Array.from({ length: end - start }, (_, i) => start + i),
    holes: [],
});
/** A decoded scalar `value` whose source is [start, end) (quotes, escapes and indentation included). */
export function decoded(file: string, value: string, start: number, end: number): Src {
    const m = align(value, file.slice(start, end));
    return { text: value, at: Array.from(m, (o) => (o < 0 ? -1 : start + o)), holes: [] };
}
export function cat(...parts: Src[]): Src {
    const out: Src = { text: "", at: [], holes: [] };
    for (const p of parts) {
        for (const h of p.holes)
            out.holes.push({ ...h, start: h.start + out.text.length, end: h.end + out.text.length });
        out.text += p.text;
        for (const o of p.at) out.at.push(o);
    }
    return out;
}
export const join = (parts: Src[], sep: string): Src => cat(...parts.flatMap((p, i) => (i ? [made(sep), p] : [p])));
export const slice = (s: Src, a: number, b = s.text.length): Src => ({
    text: s.text.slice(a, b),
    at: s.at.slice(a, b),
    holes: s.holes.filter((h) => h.start >= a && h.end <= b).map((h) => ({ ...h, start: h.start - a, end: h.end - a })),
});
export function trim(s: Src): Src {
    const a = s.text.length - s.text.trimStart().length;
    return slice(s, a, Math.max(a, s.text.trimEnd().length));
}
export const lines = (s: Src): Src[] => split(s, /\r?\n/g);
export function split(s: Src, re: RegExp): Src[] {
    const out: Src[] = [];
    let at = 0;
    for (const m of s.text.matchAll(re)) {
        out.push(slice(s, at, m.index));
        at = m.index + m[0].length;
    }
    return [...out, slice(s, at)];
}
const span = (s: Src, a: number, b: number) => {
    const known = s.at.slice(a, b).filter((o) => o >= 0);
    return known.length ? [Math.min(...known), Math.max(...known) + 1] : [-1, -1];
};
/** Every match of `re` replaced by what `f` gives: text standing for the match, a computed part, or null (unchanged). */
export function replace(
    s: Src,
    re: RegExp,
    f: (m: RegExpMatchArray) => string | Omit<Src, "at"> | Pick<Hole, "name" | "from"> | null
): Src {
    const out: Src[] = [];
    let at = 0;
    for (const m of s.text.matchAll(re)) {
        const end = m.index! + m[0].length;
        if (s.holes.some((h) => m.index! < h.end && end > h.start)) continue;
        const r = f(m);
        if (r === null) continue;
        out.push(slice(s, at, m.index));
        const [a, b] = span(s, m.index!, end);
        if (typeof r === "string") out.push(made(r, a, b));
        else if ("text" in r) out.push({ ...made(r.text, a, b), holes: r.holes });
        else {
            // As mask(): a word of `_`, first `.` where it would extend a name.
            const text = `${/[$\w]$/.test(cat(...out).text) ? "." : "_"}____`;
            out.push({ ...made(text, a, b), holes: [{ start: 0, end: text.length, ...r }] });
        }
        at = end;
    }
    return cat(...out, slice(s, at));
}
export const UNKNOWN_VALUE = { name: null, from: null } as const;

/** The words of a command line that runs without a shell, written so that a shell reads the same words: operators and
 * globs in it are text. `expand`: the tool expands `$NAME` / `${NAME}` itself. */
export function argv(s: Src, expand = false): Src {
    const words: Src[] = [];
    const t = s.text;
    const plain = expand ? /^[\w./:=@%+,$-]+$/ : /^[\w./:=@%+,-]+$/;
    for (let i = 0; i < t.length;) {
        if (/\s/.test(t[i])) {
            i++;
            continue;
        }
        const start = i;
        let value = "";
        while (i < t.length && !/\s/.test(t[i])) {
            const q = t[i];
            if (q === "\\" && i + 1 < t.length) {
                value += t[i + 1];
                i += 2;
            } else if (q === "'" || q === '"') {
                const end = t.indexOf(q, i + 1);
                value += t.slice(i + 1, end < 0 ? t.length : end);
                i = end < 0 ? t.length : end + 1;
            } else value += t[i++];
        }
        const w = slice(s, start, i);
        const simple =
            plain.test(w.text) || (expand && /^("[^"`\\]*"|'[^']*'|\$\{\w+\}|[\w./:=@%+,$-])+$/.test(w.text));
        if (simple || w.text === '"$@"') words.push(w);
        else if (w.holes.length) words.push(cat(made('"'), w, made('"')));
        else words.push(made(quote(value), ...(span(s, start, i) as [number, number])));
    }
    return join(words, " ");
}
export const quote = (t: string) => (/^[\w./:=@%+,-]+$/.test(t) ? t : `'${t.replace(/'/g, "'\\''")}'`);
/** `s` with the caller's arguments after it. */
export const withArgs = (s: Src): Src => cat(s, made(' "$@"'));
/** Command lines that each run in a shell of their own: a directory or variable set by one does not reach the next. */
export const separate = (cmds: Src[]): Src =>
    join(
        cmds.map((c) =>
            cmds.length > 1 && /(^|[\s;&(])(cd|pushd|export|exit|set|exec)\b|\w=/.test(c.text)
                ? cat(made("("), c, made("\n)"))
                : c
        ),
        "\n"
    );

/** Parsed-text ranges -> locations in the file; `whole`: used where none of the text is in the file. */
export function mapper(s: Src, loc: (a: number, b: number) => Loc, whole: Loc): Mapper {
    return (a, b) => {
        let lo = -1;
        let hi = -1;
        let exact = true;
        for (let i = a; i < b; i++) {
            const o = s.at[i];
            if (o < 0) {
                exact = false;
                continue;
            }
            if (hi >= 0 && o !== hi + 1) exact = false;
            lo = lo < 0 ? o : Math.min(lo, o);
            hi = Math.max(hi, o);
        }
        if (lo < 0) return { loc: whole, precision: "scalar" };
        return { loc: loc(lo, hi + 1), precision: exact ? "exact" : "span" };
    };
}
