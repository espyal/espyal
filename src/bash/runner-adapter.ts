// Bash -> runner interface (src/gha/runner/interface.ts): the file operations of every analysed script, with the
// structure of the written text where it is static, and the environment reads the shell layer left to the runner.
// Reads the graph (bash AST rows, FileWrite / FileRead nodes, CALLS_SCRIPT, the bindings of binding.ts) and the
// ShellAnalysis results; interprets nothing about GitHub Actions itself. Paths resolve as Phase 4 resolves script paths:
// against the Script's working directory, the command's static cd stack and, in a shell file, the directory each
// invocation chain starts it from (one operation per chain, so each has one start; its `sites` tag the edges).
import { posix } from "node:path";
import type { Graph } from "../graph.js";
import type { EnvRead, ExecContext, PathRef, ResourceOperation, Segment } from "../gha/runner/interface.js";
import { nodeId, type EdgeRow, type NodeRow, type Rel } from "../schema.js";
import { LANGUAGE, shellDiagnostic } from "./frontend.js";
import { startDirectory, type CommandInfo, type ShellAnalysis } from "./semantics.js";

const LAST = Number.MAX_SAFE_INTEGER; // order of code in a function body: it runs where it is called (unknown)
const CHAINS = 16; // invocation chains kept per shell file; beyond, one per invoking command (SHELL_ANALYSIS_LIMIT)
const INPUTS = new Set(["Hdoc", "DashHdoc", "WordHdoc", "RdrIn", "DplOut", "DplIn"]); // keep the stdout structure
// Runner variables that name a directory: `$NAME/rest` resolves against that base (when the variable is inherited).
const BASES: Record<string, PathRef["base"]> = {
    GITHUB_WORKSPACE: "workspace",
    RUNNER_TEMP: "runner-temp",
    HOME: "home",
};

/** A command that runs a program of another language (`node f.js`), in one invocation chain of the code it is in. */
export type ShellSite = {
    context: ExecContext;
    sites: string[]; // the commands that start the program, outermost first, ending with the command itself
    dir: string; // the directory the command runs in: workspace-relative, absolute after `cd /x`, "?" when unknown
    conditional: boolean; // the command runs only on some paths (or after a top-level exit)
    key: number[]; // its execution-order key among the step's operations (the program's operations extend it)
};
/** An operation with its execution-order key (ordered with the Bash operations of its step). */
export type Keyed = ResourceOperation & { key: number[] };
/** Operations and reads of programs run by Bash commands or by the runner itself (JavaScript, Phase 6), given the
 * invocation chains of any command (`at`). */
export type MoreOperations = (at: (command: string) => ShellSite[]) => { ops: Keyed[]; reads: EnvRead[] };

export function runnerOperations(
    g: Graph,
    analyses: ShellAnalysis[],
    more?: MoreOperations
): { ops: ResourceOperation[]; reads: EnvRead[] } {
    const parent = new Map<string, EdgeRow>(); // bash AST node -> the SON edge into it
    const into = new Map<string, EdgeRow[]>();
    const spliced = new Map<string, number>(); // AST node -> number of `${{ }}` placeholders in it
    for (const e of g.edges) {
        if (e.rel === "SON" && g.node(e.to).language === LANGUAGE) parent.set(e.to, e);
        const k = `${e.rel}\0${e.to}`;
        const a = into.get(k);
        if (a) a.push(e);
        else into.set(k, [e]);
    }
    for (const n of g.nodes.values())
        if (n.type === "Interpolation" && n.language === LANGUAGE) {
            const at = g.out(n.id, "DERIVED_FROM")[0].to;
            spliced.set(at, (spliced.get(at) ?? 0) + 1);
        }
    const incoming = (id: string, rel: Rel) => into.get(`${rel}\0${id}`) ?? [];
    const kids = (id: string, key: string) =>
        g
            .out(id, "SON")
            .filter((e) => e.key === key)
            .map((e) => g.node(e.to));
    const props = (id: string) => g.props(id);
    const ast = (id: string) => g.out(id, "DERIVED_FROM")[0].to;

    /** The script's Step, and its Job or (composite inner step) Action. */
    const contextOf = (script: string): ExecContext => {
        const step = incoming(script, "EXECUTES").find((e) => g.node(e.from).type === "Step")!.from;
        const owner = g.node(incoming(step, "HAS_STEP")[0].from);
        return owner.type === "Job" ? { step, job: owner.id } : { step, job: null, action: owner.id };
    };
    /** Up the AST from `id`: the root, whether it runs only on some paths, whether in a function body, and whether in
     * a subshell (where `exit` ends only the subshell). */
    const climb = (id: string) => {
        let conditional = false;
        let fn = false;
        let sub = false;
        for (let x = id; ;) {
            const e = parent.get(x);
            const p = e && g.node(e.from);
            if (!p || p.language !== LANGUAGE) return { root: x, conditional, fn, sub };
            const op = props(p.id);
            if (["Subshell", "CmdSubst", "ProcSubst"].includes(p.type) || /^Pipe/.test(String(op.opName))) sub = true;
            if (
                (p.type === "IfClause" && e.key !== "cond") ||
                ((p.type === "WhileClause" || p.type === "ForClause") && e.key === "do") ||
                (p.type === "BinaryCmd" && e.key === "y" && /^(AndStmt|OrStmt)$/.test(String(op.opName))) ||
                (p.type === "Stmt" && op.background) ||
                ["CaseItem", "CoprocClause", "FuncDecl"].includes(p.type)
            )
                conditional = true;
            if (p.type === "FuncDecl") fn = true;
            x = p.id;
        }
    };

    // ---- written text ----
    /** A literal part; one with `${{ }}` placeholders (same-length `_` runs, see mask()) splits around them. */
    const literal = (n: NodeRow): Segment[] => {
        const k = spliced.get(n.id);
        const text = n.value ?? "";
        if (!k) return [{ text }];
        const holes = [...text.matchAll(/[._]_{4,}/g)];
        if (holes.length !== k) return [{ value: n.id }];
        const out: Segment[] = [];
        let at = 0;
        for (const h of holes) {
            out.push({ text: text.slice(at, h.index) }, { value: n.id });
            at = h.index + h[0].length;
        }
        return [...out, { text: text.slice(at) }];
    };
    const word = (w: NodeRow): Segment[] => {
        if (spliced.has(w.id)) return [{ value: w.id }];
        return kids(w.id, "parts").flatMap((p) =>
            p.type === "Lit" || p.type === "SglQuoted"
                ? literal(p)
                : p.type === "DblQuoted"
                  ? word(p)
                  : [{ value: p.id }]
        );
    };
    const isText = (s: Segment[]) => s.every((x) => "text" in x);
    const flat = (s: Segment[]) => s.map((x) => ("text" in x ? x.text : "")).join("");
    /** What a statement's heredoc / here-string gives its command as input, else null. */
    const stdin = (stmt: string): Segment[] | null => {
        for (const r of kids(stmt, "redirs")) {
            const op = props(r.id).opName;
            if (op === "Hdoc" || op === "DashHdoc") return kids(r.id, "hdoc").flatMap(word);
            if (op === "WordHdoc") return [...kids(r.id, "word").flatMap(word), { text: "\n" }];
        }
        return null;
    };
    /** printf's output for a static format (`\n` `\t` `\\` escapes, `%%`, each directive one argument), else null. */
    const printf = (format: string, args: Segment[][]): Segment[] | null => {
        const out: Segment[] = [];
        let used = 0;
        const re = /\\(.)|%%|%[-+ #0]*\d*(?:\.\d+)?[a-zA-Z]|([^\\%]+|[\\%])/g;
        for (const m of format.matchAll(re)) {
            if (m[1] !== undefined)
                out.push({ text: ({ n: "\n", t: "\t", "\\": "\\" } as Record<string, string>)[m[1]] ?? `\\${m[1]}` });
            else if (m[0] === "%%") out.push({ text: "%" });
            else if (m[2] !== undefined) out.push({ text: m[2] });
            else out.push(...(args[used++] ?? []));
        }
        // More arguments than directives: the format is reused (not modelled).
        return used && used < args.length ? null : out;
    };
    /** The text a statement writes to its standard output, when its structure is static (`skip`: the redirect being
     * interpreted); else null. */
    const stdout = (stmt: string, skip?: string): Segment[] | null => {
        if (kids(stmt, "redirs").some((r) => r.id !== skip && !INPUTS.has(String(props(r.id).opName)))) return null;
        const [cmd] = kids(stmt, "cmd");
        if (!cmd) return null;
        if (cmd.type === "Block" || cmd.type === "Subshell") {
            const parts = kids(cmd.id, "stmts").map((s) => stdout(s.id));
            return parts.every((p) => p !== null) ? parts.flat() : null;
        }
        if (cmd.type === "DeclClause") return [];
        if (cmd.type !== "CallExpr") return null;
        const [name, ...args] = kids(cmd.id, "args").map(word);
        if (!name) return []; // an assignment
        const command = isText(name) ? flat(name) : null;
        if (command === "echo") {
            let i = 0;
            let flags = "";
            for (; i < args.length && isText(args[i]) && /^-[neE]+$/.test(flat(args[i])); i++) flags += flat(args[i]);
            const out = args.slice(i).flatMap((a, j) => (j ? [{ text: " " }, ...a] : a));
            const escaped = out.map((s) =>
                "text" in s && flags.includes("e") ? { text: s.text.replace(/\\n/g, "\n") } : s
            );
            return flags.includes("n") ? escaped : [...escaped, { text: "\n" }];
        }
        if (command === "printf" && args.length && isText(args[0]) && flat(args[0]) !== "-v")
            return printf(flat(args[0]), args.slice(1));
        if (command === "cat" && args.every((a) => isText(a) && flat(a).startsWith("-") && flat(a) !== "-"))
            return stdin(stmt);
        // Any other command: its output, as one value (none modelled: unknown text).
        const out = g.nodes.has(stream(cmd.id)) ? stream(cmd.id) : null;
        return out ? [{ value: out }] : null;
    };
    const stream = (cmdAst: string) => nodeId("StandardStream", LANGUAGE, cmdAst, "stdout"); // as semantics.ts
    /** The statement-level text a FileWrite receives (fd 1 only: a redirect of stdout, or a tee operand); undefined
     * when not structured (an opaque command's whole output is one value of unknown text). */
    const content = (fw: NodeRow, at: string): Segment[] | undefined => {
        if (props(fw.id).fd !== "1") return undefined;
        const up = parent.get(at)!;
        let out: Segment[] | null;
        if (g.node(at).type === "Redirect") out = stdout(up.from, at);
        else {
            // A tee operand: tee's input, a heredoc / here-string or the output of the left side of `x | tee f`.
            const stmt = parent.get(up.from)?.from;
            const pipe = stmt ? parent.get(stmt) : undefined;
            const left = pipe?.key === "y" && props(pipe.from).opName === "Pipe" ? kids(pipe.from, "x")[0] : undefined;
            out = (stmt ? stdin(stmt) : null) ?? (left ? stdout(left.id) : null);
        }
        const opaque = out?.length === 1 && "value" in out[0] && g.node(out[0].value).type === "StandardStream";
        return out && !opaque ? out : undefined;
    };

    // ---- operations, per execution context ----
    const byRoot = new Map(analyses.map((a) => [a.root, a]));
    const byOwner = new Map(analyses.map((a) => [a.owner, a]));
    const owners = new Map<string, ShellAnalysis>(); // ShellCommand -> its analysis
    const infos = new Map<string, CommandInfo>();
    const plain = new Set<string>(); // ParamExp reads of an inherited value, unchanged (`$X`, `${X}`)
    for (const a of analyses) {
        for (const c of a.commands) {
            owners.set(c.id, a);
            infos.set(c.id, c);
        }
        for (const r of a.free) if (!r.certainty && (r.kind ?? "value") === "value") plain.add(r.node);
    }
    /** Where a program runs: the inline script and the commands that start it (outermost first). `start`: the directory
     * it starts in; `order`: per site, its place among the configured scripts of that command; `possible`: a command
     * runs it only on a condition, or may not. `merged`: beyond CHAINS, one chain per invoking command (its outer
     * sites are not known). */
    type Chain = {
        script: string;
        sites: string[];
        order: number[];
        start: string;
        possible?: true;
        merged?: true;
    };
    const memo = new Map<string, Chain[]>();
    const active = new Set<string>();
    let cut = false; // a recursive invocation was cut below: the result depends on the entry, not memoised
    const chains = (owner: string): Chain[] => {
        if (g.node(owner).type === "Script") {
            const wd = g.props(owner).workingDirectory as string | null | undefined;
            return [{ script: owner, sites: [], order: [], start: startDirectory(wd) }];
        }
        if (memo.has(owner)) return memo.get(owner)!;
        if (active.has(owner)) return ((cut = true), []);
        active.add(owner);
        const outer = cut;
        cut = false;
        const out = new Map<string, Chain>();
        for (const e of [...incoming(owner, "CALLS_SCRIPT"), ...incoming(owner, "RESOLVES_TO")]) {
            const a = owners.get(e.from);
            const p = JSON.parse(e.props!);
            // A container has files of its own; an installed hook does not run.
            if (!a || p.mode === "interpreter" || p.isolated || p.install) continue;
            for (const c of chains(a.owner)) {
                const chain: Chain = {
                    ...c,
                    sites: [...c.sites, e.from],
                    order: [...c.order, p.order ?? 0],
                    start: p.dir ?? startAt(c.start, e.from),
                };
                if (p.resolution && p.resolution !== "definite") chain.possible = true;
                out.set(JSON.stringify(chain), chain);
            }
        }
        let list = [...out.values()];
        if (list.length > CHAINS) {
            // Merge the chains through each invoking command: start directory kept only when they all agree.
            const by = new Map<string, Chain>();
            for (const c of list) {
                const k = JSON.stringify([c.script, c.sites.at(-1)]);
                const { start } = c;
                const m = by.get(k);
                by.set(k, {
                    script: c.script,
                    sites: c.sites.slice(-1),
                    order: c.order.slice(-1),
                    merged: true,
                    start: m && m.start !== start ? "?" : start,
                });
            }
            list = [...by.values()];
            const { startOffset, endOffset, line, col, endLine, endCol } = g.node(byOwner.get(owner)!.root);
            if (!g.nodes.has(nodeId("Diagnostic", LANGUAGE, g.node(owner).file!, owner, "SHELL_ANALYSIS_LIMIT")))
                shellDiagnostic(
                    g,
                    g.node(owner).file!,
                    owner,
                    { startOffset, endOffset, line, col, endLine, endCol },
                    "SHELL_ANALYSIS_LIMIT",
                    `More than ${CHAINS} invocation chains run this file: its file operations are attributed to the command that runs it, without the outer invocations (order unknown, runner state conditional)`,
                    "warning"
                );
        }
        active.delete(owner);
        if (!cut) memo.set(owner, list);
        cut ||= outer;
        return list;
    };
    /** The directory a chain starts its program in (relative to the workspace; absolute after `cd /x`; "?" unknown):
     * the Script's working directory, then each invoking command's directory (as Phase 4's script resolution). */
    const startAt = (d: string, site: string) => {
        const cwd = infos.get(site)!.cwd;
        if (d === "?" || cwd === "unknown") return "?";
        const cur = cwd.at(-1)!;
        return cur.startsWith("/") ? cur : posix.join(d, cur);
    };
    /** The directory stack where an operation runs: its command's; for a redirect of a compound statement, that of the
     * first command inside it; for a statement with no command (`$(<file)`), that of the command whose word holds it,
     * unless a cd-like command runs between the two (unknown). */
    const cwdOf = (node: string, a: ShellAnalysis): CommandInfo["cwd"] => {
        const by = incoming(node, "DECLARES")[0]?.from;
        if (by && infos.has(by)) return infos.get(by)!.cwd;
        const stmt = g.node(parent.get(ast(node))!.from);
        const cmds = a.commands.map((c) => ({ c, n: g.node(c.ast) }));
        const first = cmds
            .filter(({ n }) => n.startOffset! >= stmt.startOffset! && n.endOffset! <= stmt.endOffset!)
            .sort((x, y) => x.n.startOffset! - y.n.startOffset!)[0];
        if (first) return first.c.cwd;
        for (let x = parent.get(stmt.id)?.from; x; x = parent.get(x)?.from) {
            const outer = cmds.find(({ c }) => c.ast === x);
            if (!outer) continue;
            const moved = cmds.some(
                ({ c, n }) =>
                    c !== outer.c &&
                    ["cd", "pushd", "popd"].includes(c.name ?? "") &&
                    n.startOffset! >= outer.n.startOffset! &&
                    n.startOffset! < stmt.startOffset!
            );
            return moved ? "unknown" : outer.c.cwd;
        }
        return "unknown";
    };
    const unknown = (reason: string): PathRef => ({ base: "unknown", text: null, reason });
    /** The word a variable read takes its whole value from: its only definition's value word (`f="$1"`), or for a
     * positional parameter of a shell file, the argument word at the invoking command `site`. Else null. */
    const origin = (read: string, site: string | undefined): NodeRow | null => {
        const into = incoming(read, "FLOWS_TO");
        const d = into.length === 1 && JSON.parse(into[0].props!).via === "REACHES" ? g.node(into[0].from) : null;
        if (d?.type === "Assign") return kids(d.id, "value")[0] ?? null;
        if (d?.type !== "ShellParameter" || !site) return null;
        const args = incoming(d.id, "FLOWS_TO").filter((e) => {
            const ep = JSON.parse(e.props!);
            return ep.call === "enter" && ep.site === site;
        });
        return args.length === 1 && g.node(args[0].from).type === "Word" ? g.node(args[0].from) : null;
    };
    /** A path word: static, `~/rest`, or `$GITHUB_WORKSPACE` / `$RUNNER_TEMP` / `$HOME` + static `/rest`; relative
     * paths against the start directory and the directory stack. Never an invented absolute path. A variable at the
     * head (`"$f"`, `$1/x`) takes the path of the word it comes from (`origin`; `sites`: the invoking commands,
     * outermost first) when that does not depend on a working directory. */
    const resolve = (w: NodeRow, cwd: CommandInfo["cwd"], start: string, sites: string[] = []): PathRef => {
        const segs = word(w);
        const [head, ...rest] = segs;
        let base: PathRef["base"];
        let rel: string;
        if (isText(segs)) {
            const t = flat(segs);
            const tilde = kids(w.id, "parts")[0]?.type === "Lit" && /^~(\/|$)/.test(t); // expanded only unquoted
            if (t.startsWith("/")) return { base: "absolute", text: posix.normalize(t) };
            if (tilde) [base, rel] = ["home", t.slice(2) || "."];
            else if (t.startsWith("~") || !t) return unknown("path not static");
            else {
                const cur = cwd === "unknown" ? null : cwd.at(-1)!;
                if (cur === null || start === "?") return unknown("working directory unknown");
                const dir = cur.startsWith("/") ? cur : posix.join(start, cur);
                if (dir.startsWith("/")) return { base: "absolute", text: posix.join(dir, t) };
                [base, rel] = ["workspace", posix.join(dir, t)];
            }
        } else {
            const tail = flat(rest);
            const v =
                head && "value" in head && plain.has(head.value) ? BASES[g.node(head.value).name ?? ""] : undefined;
            if (!isText(rest) || !(tail === "" || tail.startsWith("/"))) return unknown("path not static");
            if (v) [base, rel] = [v, tail.slice(1) || "."];
            else {
                const param = head && "value" in head && g.node(head.value).name?.match(/^\d+$/);
                const o = head && "value" in head ? origin(head.value, param ? sites.at(-1) : undefined) : null;
                const r = o ? resolve(o, "unknown", "?", param ? sites.slice(0, -1) : sites) : null;
                if (!r || r.base === "unknown") return unknown("path not static");
                [base, rel] = [r.base, posix.join(r.text!, tail.slice(1) || ".")];
                if (base === "absolute") return { base, text: posix.normalize(rel) };
            }
        }
        const text = posix.normalize(rel);
        return text === ".." || text.startsWith("../") ? unknown(`path leaves the ${base} directory`) : { base, text };
    };
    // The operations: FileWrite / FileRead nodes, and a file that `source`, a script or an interpreter command runs where
    // Phase 4 could not resolve it to a parsed file (READS only: a computed `$RUNNER_TEMP/x.sh`, a file written earlier).
    const found: { node: string; kind: ResourceOperation["kind"]; w: NodeRow | null; flows?: false; home?: string }[] =
        [];
    for (const n of g.nodes.values()) {
        if ((n.type !== "FileWrite" && n.type !== "FileRead") || n.language !== LANGUAGE) continue;
        const at = g.node(ast(n.id));
        // A program's own file (`fixed`: docker login's config): its path prop, `~/…`, not the word it is anchored on.
        const fixed = props(n.id).fixed ? String(props(n.id).path) : undefined;
        const w = fixed ? null : at.type === "Redirect" ? (kids(at.id, "word")[0] ?? null) : at;
        const kind = n.type === "FileRead" ? "read" : props(n.id).append ? "append" : "write";
        found.push({ node: n.id, kind, w, home: fixed?.replace(/^~\//, "") });
    }
    for (const c of infos.values()) {
        const to = ["source", "script", "interpreter"].includes(c.kind)
            ? g.out(c.id, "CALLS_SCRIPT").map((e) => g.node(e.to))
            : [];
        const u = to.every((t) => t.type === "UnresolvedReference") ? to[0] : undefined;
        const w = u && g.out(u.id, "DERIVED_FROM")[0] && g.node(ast(u.id));
        if (w?.type === "Word") found.push({ node: c.id, kind: "read", w, flows: false });
    }
    // Q10 (documented: a step's script ends at `exit`): a program's top-level `exit` / `return` (not in a function body
    // or subshell) ends it; operations after one may not run. (`exit` in a called function is not followed.)
    const exits = new Map<string, number[]>(); // program root -> offsets of its top-level exit / return commands
    for (const c of infos.values()) {
        if (c.name !== "exit" && c.name !== "return") continue;
        const up = climb(c.ast);
        if (!up.fn && !up.sub) exits.set(up.root, [...(exits.get(up.root) ?? []), g.node(c.ast).startOffset!]);
    }
    const after = (root: string, id: string) => (exits.get(root) ?? []).some((x) => x < g.node(id).startOffset!);
    const raw: (ResourceOperation & { key: number[] })[] = [];
    for (const { node, kind, w, flows, home } of found) {
        const at = ast(node);
        const here = climb(at);
        const a = byRoot.get(here.root);
        if (!a) continue;
        const p = props(node);
        const target = p.target ? g.node(p.target as string).name : null;
        const written = kind === "read" || flows === false ? undefined : content(g.node(node), at);
        const cwd = target ? "unknown" : flows === false ? infos.get(node)!.cwd : cwdOf(node, a);
        for (const c of chains(a.owner)) {
            const sites = c.sites.map((s) => ({ ...climb(ast(s)), id: s }));
            const path: PathRef = target
                ? { base: "runner-file", text: target }
                : home
                  ? { base: "home", text: home }
                  : w
                    ? resolve(w, cwd, c.start, c.sites)
                    : unknown("path not static");
            raw.push({
                node,
                kind,
                path,
                context: contextOf(c.script),
                order: 0,
                conditional:
                    !!c.merged ||
                    !!c.possible ||
                    here.conditional ||
                    after(here.root, at) ||
                    sites.some((s) => s.conditional || after(s.root, ast(s.id))),
                content: written,
                site: c.sites.at(-1),
                sites: c.sites.length > 1 ? c.sites : undefined,
                flows,
                // A child program runs once its command's words are expanded: after the command's own operations.
                // A merged chain's position is not known: last.
                key: [
                    ...(c.merged ? [LAST] : []),
                    ...sites.flatMap((s, i) => [s.fn ? LAST : g.node(s.id).endOffset!, c.order[i]]),
                    here.fn ? LAST : g.node(node).startOffset!,
                ],
            });
        }
    }
    /** Where command `cmd` runs, per invocation chain of its code (a program it starts inherits these). */
    const at = (cmd: string): ShellSite[] => {
        const a = owners.get(cmd);
        if (!a) return [];
        return chains(a.owner).map((c) => {
            const sites = [...c.sites, cmd].map((s) => ({ ...climb(ast(s)), id: s }));
            return {
                context: contextOf(c.script),
                sites: [...c.sites, cmd],
                dir: startAt(c.start, cmd),
                conditional: !!c.merged || !!c.possible || sites.some((s) => s.conditional || after(s.root, ast(s.id))),
                key: [
                    ...(c.merged ? [LAST] : []),
                    ...sites.flatMap((s, i) => [s.fn ? LAST : g.node(s.id).endOffset!, c.order[i] ?? 0]),
                ],
            };
        });
    };
    const extra = more?.(at) ?? { ops: [], reads: [] };
    raw.push(...extra.ops);
    // Execution order within each step: by the invoking commands' positions, then the operation's.
    const cmp = (a: number[], b: number[]) => {
        for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
        return a.length - b.length;
    };
    const ops: ResourceOperation[] = [];
    const steps = [...new Set(raw.map((o) => o.context.step))];
    for (const step of steps)
        raw.filter((o) => o.context.step === step)
            .sort((a, b) => cmp(a.key, b.key) || (a.node < b.node ? -1 : a.node > b.node ? 1 : 0))
            .forEach(({ key: _, ...o }, i) => ops.push({ ...o, order: i }));

    // ---- environment reads of inline scripts (shell files read through the entries bound at their sites) ----
    const reads: EnvRead[] = [];
    for (const a of analyses) {
        if (g.node(a.owner).type !== "Script") continue;
        const context = contextOf(a.owner);
        for (const r of a.free) {
            const boundTo = incoming(r.node, "FLOWS_TO")
                .filter((e) => {
                    const ep = JSON.parse(e.props!);
                    return (
                        ep.channel === "environment" &&
                        (ep.site ?? null) === r.site &&
                        g.node(e.from).language !== LANGUAGE
                    );
                })
                .map((e) => e.from);
            reads.push({
                node: r.node,
                name: r.name,
                context,
                site: r.site ?? undefined,
                boundTo,
                kind: r.kind,
                certainty: r.certainty,
                reader: r.command ?? r.process,
            });
        }
    }
    return { ops, reads: [...reads, ...extra.reads] };
}
