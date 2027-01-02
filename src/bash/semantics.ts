// Shell semantics and data flow (Phase 4, Stages 3–4) over the AST of one script, inline or a file. Nothing is run.
//   - semantic nodes: ShellProcess (the script and every subprocess), ShellFunction, ShellCommand, ShellVariable,
//     ShellParameter, StandardStream, FileWrite / FileRead, and per function ImplicitInput / per call CallOutput;
//   - READS / WRITES access edges from commands to variable identities;
//   - FLOWS_TO edges from reaching definitions: per body (the script, each function) a state name -> definitions, kill
//     and gen in sequence, union at branch merges, loops to a bounded fixed point, a copy of the state for every
//     subprocess (its definitions never reach the parent). Functions are analysed once per pass, callees first, with an
//     ImplicitInput per free name; call sites bind through call edges (`call: enter|exit`, `site` = the calling
//     ShellCommand). The passes repeat until the function summaries are stable (recursion terminates: summaries, never
//     inlining).
// Free reads at the script's top level stay unbound here and are returned: binding.ts binds those of inline scripts
// to the YAML environment and runner variables (Stage 5). Shell files (Stage 6) are analysed together with the inline
// scripts: a script / source / interpreter command with a path operand gets CALLS_SCRIPT to the repository file it
// names (or an UnresolvedReference), and executing or sourcing a shell file binds at the command like a function call,
// with the file's summary (free names, assignments, exports, unsets, parameters, streams, functions). The passes run over
// every root (alternately callers first and callees first, each using what the roots before it found) until all
// summaries, and the directories each file is started from, are stable.
import { posix } from "node:path";
import {
    BinAritOperator as BA,
    BinCmdOperator as BC,
    BinTestOperator as BT,
    CaseOperator as CO,
    ParExpOperator as PE,
    ProcOperator,
    RedirOperator as RO,
    UnAritOperator as UA,
    UnTestOperator as UT,
} from "sh-syntax/sync";
import { envVars, locator, type Graph, type Loc } from "../graph.js";
import type { FlowKind } from "../gha/dataflow.js";
import { nodeId, type Rel } from "../schema.js";
import { formatOf } from "../tools/config.js";
import { effectsOf, isPythonTool, resolveCommand } from "../tools/registry.js";
import { mapper } from "../tools/source.js";
import type { Effect, Model, Outcome, Repo, Step, Target } from "../tools/types.js";
import {
    ingestShell,
    LANGUAGE,
    placement,
    SHELL_EXT,
    shellDiagnostic,
    type ShellNode,
    type ShellResult,
} from "./frontend.js";

/** Commands whose standard input reaches their standard output (`transform`, possible). Everything else that is not a
 * builtin or function is opaque: its arguments and input end there, its output has no inflow. The encoders and dumps
 * (base64(1), base32(1), basenc(1), xxd(1), rev(1), od(1), hexdump(1), uuencode(1)) print a reversible form of their
 * input (decoding with `-d` too). */
export const FILTERS = new Set(
    "cat tee tr head tail cut sort uniq grep sed awk jq base64 base32 basenc xxd rev od hexdump uuencode".split(" ")
);
/** Filters that read the files named after their options (POSIX utilities, GNU coreutils, grep, sed, gawk and jq
 * manuals): options whose value is the next word, and how many operands come before the files, or (`script`) the
 * options that replace them. */
const FILE_FILTERS: Record<string, { valued: string; before?: number; script?: string }> = {
    head: { valued: "-n -c --lines --bytes" },
    tail: { valued: "-n -c -s --lines --bytes --pid --sleep-interval" },
    sort: { valued: "-k -t -o -S -T --key --field-separator --output --buffer-size --parallel" },
    cut: { valued: "-b -c -d -f --bytes --characters --delimiter --fields --output-delimiter" },
    base64: { valued: "-w --wrap" },
    grep: {
        valued: "-e -f -m -A -B -C --regexp --file --max-count --include --exclude --exclude-dir --color",
        before: 1,
        script: "-e -f --regexp --file",
    },
    sed: { valued: "-e -f -l --expression --file --line-length", before: 1, script: "-e -f --expression --file" },
    awk: { valued: "-F -v -f --field-separator --assign --file", before: 1, script: "-f --file" },
    jq: { valued: "-f --from-file --indent -L", before: 1, script: "-f --from-file" },
};
/** Programs that run code of another language: their arguments end as `unsupported-language`, except `node` /
 * `nodejs` running a parsed JavaScript file (bound as a program, see Program). */
/** Node.js options whose value is the next word when not written `--opt=value` (cli.md, v24). */
const NODE_VALUE = new Set(
    [
        "-r --require --import --loader --experimental-loader -C --conditions --env-file --env-file-if-exists",
        "--input-type --title --redirect-warnings --disable-warning --inspect-port --unhandled-rejections",
        "--dns-result-order --icu-data-dir --openssl-config --diagnostic-dir --report-dir --report-directory",
        "--report-filename --report-signal --cpu-prof-dir --cpu-prof-name --heap-prof-dir --heap-prof-name",
        "--test-reporter --test-reporter-destination --test-name-pattern --test-skip-pattern --watch-path",
        "--trace-event-categories --trace-event-file-pattern --secure-heap --secure-heap-min --localstorage-file",
    ].flatMap((l) => l.split(" "))
);
/** Node.js options after which no script file runs with the remaining words as its arguments. */
const NODE_MODES = new Map([
    ...["-e", "--eval"].map((o) => [o, "inline code (-e/--eval)"] as const),
    ...["-p", "--print", "-pe", "-ep"].map((o) => [o, "inline code (-p/--print)"] as const),
    ["--test", "the test runner (--test: test files run as child processes)"],
    ["--run", "a package.json script (--run)"],
    ...["-c", "--check"].map((o) => [o, "a syntax check (--check: nothing runs)"] as const),
    ...["-i", "--interactive"].map((o) => [o, "an interactive session (-i)"] as const),
    ...["-v", "--version", "-h", "--help", "--v8-options"].map((o) => [o, `information (${o}: nothing runs)`] as const),
]);
export const INTERPRETERS = new Set(
    "node nodejs python python2 python3 pypy pypy3 ruby perl php deno bun tsx ts-node pwsh powershell lua Rscript zsh ksh fish csh tcsh".split(
        " "
    )
);
const SHELLS = new Set(["bash", "sh", "dash", "ash"]);
const WRAPPERS = new Set(["command", "exec", "builtin", "sudo", "nohup", "env"]);
const BUILTINS = new Set(
    ": true false cd pushd popd dirs echo printf read mapfile readarray unset set shift return exit test [ eval exec trap alias unalias shopt getopts wait kill builtin type hash ulimit umask pwd jobs fg bg disown enable help history logout caller compgen complete times break continue".split(
        " "
    )
);
/** Runner file commands: a redirection to exactly `$NAME` (not reassigned in the script) targets the RunnerVariable. */
export const FILE_COMMANDS = ["GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_STEP_SUMMARY", "GITHUB_STATE"];
/** Default environment variables of the runner (docs.github.com, actions variables reference, read 2026-12-14), plus
 * GITHUB_STATE. Identities only: Espyal knows no values. */
export const RUNNER_VARIABLES = new Set(
    [
        ...FILE_COMMANDS,
        "CI GITHUB_ACTION GITHUB_ACTION_PATH GITHUB_ACTION_REPOSITORY GITHUB_ACTIONS GITHUB_ACTOR GITHUB_ACTOR_ID",
        "GITHUB_API_URL GITHUB_ARTIFACTS GITHUB_ARTIFACTS_LIST GITHUB_BASE_REF GITHUB_EVENT_NAME GITHUB_EVENT_PATH",
        "GITHUB_GRAPHQL_URL GITHUB_HEAD_REF GITHUB_JOB GITHUB_REF GITHUB_REF_NAME GITHUB_REF_PROTECTED GITHUB_REF_TYPE",
        "GITHUB_REPOSITORY GITHUB_REPOSITORY_ID GITHUB_REPOSITORY_OWNER GITHUB_REPOSITORY_OWNER_ID GITHUB_RETENTION_DAYS",
        "GITHUB_RUN_ATTEMPT GITHUB_RUN_ID GITHUB_RUN_NUMBER GITHUB_SERVER_URL GITHUB_SHA GITHUB_TRIGGERING_ACTOR",
        "GITHUB_WORKFLOW GITHUB_WORKFLOW_REF GITHUB_WORKFLOW_SHA GITHUB_WORKSPACE RUNNER_ARCH RUNNER_DEBUG",
        "RUNNER_ENVIRONMENT RUNNER_NAME RUNNER_OS RUNNER_TEMP RUNNER_TOOL_CACHE",
    ].flatMap((l) => l.split(" "))
);
const RUNNER_PATHS = new Set(
    "GITHUB_EVENT_PATH GITHUB_WORKSPACE RUNNER_TEMP RUNNER_TOOL_CACHE GITHUB_ACTION_PATH GITHUB_ARTIFACTS GITHUB_ARTIFACTS_LIST".split(
        " "
    )
);
/** A runner variable that YAML `env:` cannot override (docs: GITHUB_* and RUNNER_*; CI can be). */
export const isFixedRunnerVariable = (name: string) => RUNNER_VARIABLES.has(name) && name !== "CI";
/** The synthetic RunnerVariable identity of `name`. */
export const runnerVariable = (name: string) => ({
    id: nodeId("RunnerVariable", "github-actions", name),
    layer: "synthetic" as const,
    language: "github-actions",
    type: "RunnerVariable",
    file: null,
    name,
    props: {
        provider: "runner",
        kind: FILE_COMMANDS.includes(name) ? "file-command" : RUNNER_PATHS.has(name) ? "path" : "value",
    } as Record<string, unknown>,
});
/** The language of the code an interpreter runs (its own name otherwise, version digits dropped). */
const LANGUAGES: Record<string, string> = {
    node: "javascript",
    nodejs: "javascript",
    deno: "javascript",
    bun: "javascript",
    tsx: "typescript",
    "ts-node": "typescript",
    pypy: "python",
    pypy3: "python",
    pwsh: "powershell",
    Rscript: "r",
};
const LOOP_LIMIT = 16; // iterations of one loop's fixed point
const PASS_LIMIT = 8; // passes until function and script summaries are stable
/** Defaults of the command limits: how deep configured scripts may call each other, and how many are analysed. */
export const COMMAND_DEPTH = 16;
export const COMMAND_TARGETS = 2000;
export type CommandLimits = { maxCommandDepth?: number; maxCommandTargets?: number };
const NAME = /^[A-Za-z_]\w*$/;
const POSITIONAL = /^(\d+|[@*#])$/;
const SPECIAL = new Set(["?", "$", "!", "-"]);
const SELECT = new Set<number>([
    PE.DefaultUnset,
    PE.DefaultUnsetOrNull,
    PE.AssignUnset,
    PE.AssignUnsetOrNull,
    PE.AlternateUnset,
    PE.AlternateUnsetOrNull,
    PE.ErrorUnset,
    PE.ErrorUnsetOrNull,
]);
const ARITH_ASSIGN = new Set<number>([
    BA.Assgn,
    BA.AddAssgn,
    BA.SubAssgn,
    BA.MulAssgn,
    BA.QuoAssgn,
    BA.RemAssgn,
    BA.AndAssgn,
    BA.OrAssgn,
    BA.XorAssgn,
    BA.ShlAssgn,
    BA.ShrAssgn,
    BA.PowAssgn,
]);
const COMMANDS = new Set(["CallExpr", "DeclClause", "LetClause"]);
const SPLITS = new Set(["ParamExp", "CmdSubst", "ArithmExp"]);

export type CommandKind =
    "assignment" | "builtin" | "function" | "source" | "script" | "interpreter" | "external" | "dynamic";
/** Definitions of a variable reaching a point: value node ids, and whether the value from outside the body (the
 * environment, or the caller for a function) may still be the one read. */
export type Reaching = { defs: string[]; inherited: boolean };
/** A read with no definition in the script: `node` (a ParamExp / arithmetic Word, or a function's ImplicitInput bound
 * at call `site`) receives its value from whatever the caller binds to `name`. */
export type FreeRead = {
    name: string;
    node: string;
    site: string | null;
    process: string;
    command: string | null;
    kind?: FlowKind; // how the read uses the value, when not "value" (`${#X}`: size, `${X%p}`: transform …)
    certainty?: "possible"; // the environment's value is one of several reaching definitions (or may be unset)
};
export type CommandInfo = {
    id: string; // ShellCommand
    ast: string; // CallExpr / DeclClause / LetClause
    process: string; // the ShellProcess or ShellFunction that CONTAINS it
    kind: CommandKind;
    name: string | null; // static command name (after wrappers such as sudo/env/exec)
    args: (string | null)[]; // static argument words after the name, null where not static
    path: string | null; // source / script / interpreter: the static path operand
    language: string | null; // interpreter
    evaluates: boolean; // eval, trap, alias, `bash -c`, a shell reading code from stdin
    cwd: string[] | "unknown"; // directory stack relative to the start ("."), from static cd / pushd / popd
    env: Record<string, Reaching>; // exported variables (and command-local assignments) at the command
    effects: Effect[]; // what it does besides printing, as far as a command model knows
};
/** The result of analysing one shell root, as plain data for later stages. */
export type ShellAnalysis = {
    root: string; // bash AST root
    owner: string; // Script (inline), repository File, or BuildTarget / Hook (a configured script)
    file: string;
    process: string; // the script ShellProcess
    free: FreeRead[];
    commands: CommandInfo[];
    functions: { id: string; name: string; ast: string; implicit: string[]; assigns: string[]; params: string[] }[];
    final: Record<string, Reaching>; // reaching definitions at the end of the script (for `source`)
    exported: string[]; // exported at the end of the script
};
/** `target`: a configured script, with its computed parts; `isolated`: it runs in a container. */
export type ShellRoot = {
    owner: string;
    file: string;
    result: ShellResult;
    target?: { depth: number; isolated: boolean; holes: { id: string; name: string; from: "env" | "param" }[] };
};
/**
 * A program of another language that a command may run, as the shell binds it (Phase 6: a parsed JavaScript module and
 * the modules it imports locally; filled by src/javascript/node-models.ts). Node ids by what receives them: `argv` by
 * argv index (`node f.js a`: argv[2] = a, phase6-js-runtime.md J11) or `@` for the whole array, `env` by variable
 * name, the standard streams it reads / writes. `shebang`: runnable directly (`./tool a`, also argv[2] = a).
 */
export type Program = {
    shebang: boolean;
    argv: Record<string, string[]>;
    env: Record<string, string[]>;
    stdin: string[];
    stdout: string[];
};

/** An inline script's start directory, relative to the workspace, from its `working-directory` (null: the workspace
 * root); "?" when computed or absolute. */
export const startDirectory = (wd: string | null | undefined) =>
    wd == null ? "." : /\$\{\{|^[/~]/.test(wd) ? "?" : posix.normalize(wd).replace(/(.)\/$/, "$1");

type Def = { id: string; kind: FlowKind; value: boolean };
const ENTRY: Def = { id: "", kind: "value", value: true }; // the value the body starts with (caller / environment)
const UNSET: Def = { id: "-", kind: "value", value: false }; // `unset X`, `local X`: no value

/** Reaching definitions and the rest of the shell state at one point. A missing name means {ENTRY}. */
class St {
    vars = new Map<string, Map<string, Def>>();
    locals = new Set<string>();
    exported = new Set<string>();
    cwd: string[] | "unknown" = ["."];
    dead = false; // after exit / return
    copy() {
        const s = new St();
        s.vars = new Map(this.vars);
        s.locals = new Set(this.locals);
        s.exported = new Set(this.exported);
        s.cwd = this.cwd;
        s.dead = this.dead;
        return s;
    }
    defs(name: string): Def[] {
        return [...(this.vars.get(name)?.values() ?? [ENTRY])];
    }
    def(name: string, d: Def, kill: boolean) {
        const m = new Map(kill ? [] : (this.vars.get(name) ?? [[ENTRY.id, ENTRY]]));
        this.vars.set(name, m.set(d.id, d));
    }
    replace(o: St) {
        Object.assign(this, o.copy());
    }
    key() {
        const vars = [...this.vars].map(([n, m]) => [n, [...m.keys()].sort()]).sort();
        return JSON.stringify([vars, [...this.locals].sort(), [...this.exported].sort(), this.cwd, this.dead]);
    }
    static merge(a: St, b: St): St {
        if (a.dead) return b.copy();
        if (b.dead) return a.copy();
        const s = a.copy();
        for (const n of new Set([...a.vars.keys(), ...b.vars.keys()])) {
            const x = a.vars.get(n);
            const y = b.vars.get(n);
            if (x !== y) s.vars.set(n, new Map([...(x ?? [[ENTRY.id, ENTRY]]), ...(y ?? [[ENTRY.id, ENTRY]])]));
        }
        for (const l of b.locals) s.locals.add(l);
        for (const l of b.exported) s.exported.add(l);
        if (JSON.stringify(a.cwd) !== JSON.stringify(b.cwd)) s.cwd = "unknown";
        return s;
    }
}
/** What a body leaves to its caller besides assignments: exported names, and names it may unset. */
const effects = (end: St) => ({
    exported: [...end.exported].filter((n) => !end.locals.has(n)).sort(),
    unsets: varNames(end)
        .filter((n) => !end.locals.has(n) && end.vars.get(n)!.has(UNSET.id))
        .sort()
        .map((n): [string, boolean] => [n, !end.vars.get(n)!.has(ENTRY.id)]),
});
/** The variables a body may have assigned at its end (not function-local), with their definitions. */
const assigned = (end: St) =>
    varNames(end)
        .filter((n) => !end.locals.has(n))
        .map((n): [string, string[]] => [n, reaching(end, n).defs.sort()])
        .filter(([, ids]) => ids.length)
        .sort();
/** The variables in a state (not the positional parameters `set --` defines: keys `$1`, `$@`). */
const varNames = (s: St) => [...s.vars.keys()].filter((n) => !n.startsWith("$"));
const reaching = (s: St, name: string): Reaching => {
    const ds = s.defs(name);
    return { defs: ds.filter((d) => d.value && d.id !== ENTRY.id).map((d) => d.id), inherited: ds.includes(ENTRY) };
};

/** A stream or file a command writes to or reads from, created when first used. */
type Lazy = { id: string; made: boolean; get: () => string; log?: true; weak?: true };
type Io = { stdout: Lazy | null; stderr: Lazy | null; stdin: Lazy | null };
type Fn = { name: string; decl: ShellNode; id: string; shifts: boolean };
type Body = { fn: Fn | null; owner: string; ast: ShellNode };
/** A loop: the states at its `break`s (its exit) and `continue`s (its next iteration); `outer`: the loop around it. */
type Jumps = { brk: St | null; cont: St | null; outer?: Jumps };
type Ctx = { body: Body; process: string; io: Io; ret: { s: St | null }; reader: string | null; loop?: Jumps };
type Summary = {
    assigns: [string, string[]][];
    implicit: string[];
    params: string[];
    stdout: boolean;
    stdin: boolean;
    functions?: [string, string][]; // a shell file: its functions and those of the files it sources (name, id)
    exported: string[]; // exported at its end (not function-local)
    unsets: [string, boolean][]; // non-local names it may leave unset; true: on every path (the caller's value is gone)
};
/** What the passes know across roots: every repository path, the parsed shell files, every function, and from the
 * previous pass the summaries (functions by id, files by root), each file's start directories ("?": unknown) and
 * invocation modes, and the files each root sources. */
type World = {
    stepEnv: ReadonlyMap<string, string[]>; // inline script -> the names its step's `env:` sets
    paths: Set<string>;
    programs: ReadonlyMap<string, Program>;
    files: Map<string, { root: string; shifts: boolean }>; // by path; a configured script by its node id
    fns: Map<string, Fn>;
    starts: Map<string, string[]>;
    modes: Map<string, string[]>;
    sourced: Map<string, string[]>;
    repo: Repo | null;
    /** Parse a configured script on first use: its node, or why it is not analysed (a limit). */
    load: (t: Target, depth: number, isolated: boolean) => { id: string } | { limit: string };
    limited: Map<string, string>; // commands whose targets a limit cut: the limit
};
type Mode = "execute" | "source" | "interpreter";
type Invocation = { path: string; mode: Mode; start: string };
/** A callee bound at a call site: a function (`at` = its FuncDecl) or a shell file (`at` = its root). */
type Callee = {
    sum: Summary | undefined;
    at: string;
    shifts: boolean;
    mode: "function" | "source" | "execute";
    program?: Program; // a program of another language: its nodes instead of the shell file's
};
type NodeInit = Parameters<Graph["addNode"]>[0] & { props: Record<string, unknown> };
type FlowProps = {
    kind: FlowKind;
    certainty?: "possible";
    via: string;
    call?: "enter" | "exit";
    site?: string;
    split?: true;
    channel?: string;
};

/**
 * Analyse every parsed root (inline scripts first, then files, in the given order) and add the results to `g`. `paths`:
 * every file of the repository snapshot (interpreter operands may name any of them). `programs`: what other-language
 * programs read and write (see Program): `node f.js …` and a node-shebang file run directly bind to them.
 */
export function shellAnalysis(
    g: Graph,
    roots: ShellRoot[],
    paths: Iterable<string> = [],
    programs: ReadonlyMap<string, Program> = new Map(),
    commands: { repo: Repo; limits?: CommandLimits } | null = null
): ShellAnalysis[] {
    const interpolated = new Set<string>();
    for (const n of g.nodes.values())
        if (n.type === "Interpolation" && n.language === LANGUAGE) interpolated.add(g.out(n.id, "DERIVED_FROM")[0].to);
    const parsed = roots.filter((r) => r.result.root);
    const env = envVars(g);
    const stepEnv = new Map<string, string[]>();
    for (const e of g.edges)
        if (e.rel === "EXECUTES" && !stepEnv.has(e.to))
            stepEnv.set(
                e.to,
                (env.get(e.from) ?? []).map((v) => v.name!)
            );
    const world: World = {
        stepEnv,
        paths: new Set(paths),
        programs,
        files: new Map(
            parsed
                .filter((r) => g.node(r.owner).type === "File")
                .map((r) => [r.file, { root: r.result.root!, shifts: false }])
        ),
        fns: new Map(),
        starts: new Map(),
        modes: new Map(),
        sourced: new Map(),
        repo: commands?.repo ?? null,
        load,
        limited: new Map(),
    };
    const all = parsed.map((r) => analyse(g, r, interpolated, world));
    const index = new Map(parsed.map((r, i) => [r.result.root!, i]));
    const targets = new Map<string, Target>();
    // The latest invocations of each root (this pass's once it has run, else the previous pass's), and what they give:
    // the start directories and modes of each file, the files each root sources.
    const calls: Invocation[][] = all.map(() => []);
    const derive = () => {
        const by = (f: (v: Invocation) => string) => {
            const m = new Map<string, Set<string>>();
            for (const cs of calls) for (const v of cs) m.set(v.path, (m.get(v.path) ?? new Set()).add(f(v)));
            return new Map([...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, [...v].sort()]));
        };
        const sourced = new Map(
            calls.flatMap((cs, i) => {
                const ps = [...new Set(cs.filter((v) => v.mode === "source").map((v) => v.path))].sort();
                return ps.length ? [[parsed[i].result.root!, ps] as [string, string[]]] : [];
            })
        );
        return { starts: by((v) => v.start), modes: by((v) => v.mode), sourced };
    };
    const callees = (i: number) => [...new Set(calls[i].map((v) => index.get(world.files.get(v.path)!.root)!))];
    let prev = new Map<string, Summary>();
    for (let pass = 1; ; pass++) {
        // Start directories flow from callers, summaries from callees: odd passes run callers first (a file runs as
        // soon as a root that has run invokes it), even passes callees first (post-order of the invocations known).
        // Each root uses what the roots before it in this pass found (summaries, start directories).
        const callersFirst = pass % 2 === 1;
        const queue: number[] = [];
        const seen = new Set<number>();
        const post = (i: number) => {
            if (seen.has(i)) return;
            seen.add(i);
            callees(i).forEach(post);
            queue.push(i);
        };
        if (callersFirst) queue.push(...all.map((_, i) => i));
        else all.forEach((_, i) => post(i));
        const before = { starts: world.starts, modes: world.modes, sourced: world.sourced };
        const cur = new Map(prev);
        const res: ReturnType<(typeof all)[number]["run"]>[] = [];
        let known = all.length;
        const done = new Set<number>();
        while (queue.length) {
            const i = queue.shift()!;
            if (done.has(i)) continue;
            done.add(i);
            res[i] = all[i].run(cur);
            for (const [k, v] of res[i].summaries) cur.set(k, v);
            const changed = JSON.stringify(calls[i]) !== JSON.stringify(res[i].calls);
            calls[i] = res[i].calls;
            if (changed) Object.assign(world, derive());
            if (callersFirst) queue.unshift(...callees(i).filter((j) => !done.has(j)));
            // Configured scripts first reached by this root.
            for (; known < all.length; known++) queue.push(known);
        }
        const sums = new Map(res.flatMap((x) => [...x.summaries]));
        const { starts } = world;
        const state = (s: Map<string, Summary>, w: Pick<World, "starts" | "modes" | "sourced">) =>
            JSON.stringify([[...s], [...w.starts], [...w.modes], [...w.sourced]]);
        const same = state(sums, world) === state(prev, before);
        if (same || pass >= PASS_LIMIT) {
            // On the bound: the roots whose own summaries or start directories still changed.
            const moved = (x: (typeof res)[number]) =>
                [...x.summaries].some(([k, v]) => JSON.stringify(v) !== JSON.stringify(prev.get(k))) ||
                JSON.stringify(starts.get(keyOf(x.api))) !== JSON.stringify(before.starts.get(keyOf(x.api)));
            res.forEach((x, i) => all[i].commitNodes(x, !same && moved(x)));
            const cyclic = cycles();
            // Edges last: a binding may point into another root's nodes. On the bound only, a binding made from a
            // summary that changed again may name a node that no longer exists: dropped (the root has a diagnostic).
            for (const x of res)
                for (const e of x.edges.values())
                    if (same || (g.nodes.has(e.from) && g.nodes.has(e.to)))
                        g.addEdge(e.rel, e.from, e.to, {
                            key: e.key,
                            props:
                                e.rel === "RESOLVES_TO" && cyclic(x.api.root, e.to)
                                    ? { ...e.props, cyclic: true }
                                    : e.props,
                        });
            for (const [id, t] of targets)
                for (const [i, k] of (t.needs ?? []).entries()) {
                    const to = targetId({ ...t, key: k });
                    if (targets.has(to)) g.addEdge("DEPENDS_ON", id, to, { idx: i });
                }
            for (const [id, message] of world.limited) {
                const a = g.nodes.get(id);
                if (a) shellDiagnostic(g, a.file!, id, locOf(a), "COMMAND_ANALYSIS_LIMIT", message, "warning");
            }
            return res.map((x) => x.api);
        }
        prev = sums;
    }

    /** Whether a call from the root to the configured script `to` closes a cycle: `to` reaches the root again. */
    function cycles() {
        const reach = new Map<number, Set<number>>();
        const from = (i: number) => {
            let seen = reach.get(i);
            if (!seen) {
                reach.set(i, (seen = new Set([i])));
                for (const j of seen) callees(j).forEach((k) => seen!.add(k));
            }
            return seen;
        };
        return (root: string, to: string) => {
            const t = world.files.get(to);
            return !!t && from(index.get(t.root)!).has(index.get(root)!);
        };
    }
    function load(t: Target, depth: number, isolated: boolean): { id: string } | { limit: string } {
        const id = targetId(t);
        if (targets.has(id)) return { id };
        const maxDepth = commands?.limits?.maxCommandDepth ?? COMMAND_DEPTH;
        const maxTargets = commands?.limits?.maxCommandTargets ?? COMMAND_TARGETS;
        if (depth > maxDepth)
            return { limit: `Configured commands nest deeper than ${maxDepth}: ${t.name} is not analysed` };
        if (targets.size >= maxTargets)
            return { limit: `More than ${maxTargets} configured commands: ${t.name} is not analysed` };
        targets.set(id, t);
        const text = commands!.repo.text(t.file)!;
        const loc = locator(text);
        const file = configFile(g, t.file, text);
        const whole = loc(t.start, t.end);
        g.addNode({
            id,
            layer: "semantic",
            language: "config",
            type: t.type,
            file: t.file,
            loc: whole,
            name: t.name,
            props: { ...t.props, dir: t.dir, reason: t.reason, isolated: isolated || undefined },
        });
        g.addEdge("DERIVED_FROM", id, file);
        if (t.external) {
            const x = nodeId("ExternalReference", "config", t.external.name, JSON.stringify(t.external.props));
            if (!g.nodes.has(x))
                g.addNode({
                    id: x,
                    layer: "reference",
                    language: "config",
                    type: "ExternalReference",
                    file: null,
                    name: t.external.name,
                    props: t.external.props,
                });
            g.addEdge("REFERS_TO", id, x);
        }
        if (!t.code?.text.trim()) return { id };
        const result = ingestShell(g, {
            file: t.file,
            text: t.code.text,
            dialect: t.dialect,
            rootKey: id,
            owner: id,
            map: mapper(t.code, loc, whole),
        });
        if (!result.root) return { id };
        const holes = t.code.holes.flatMap((h, i) => {
            const at = placement(result.nodes, h.start, h.end);
            if (!at) return [];
            const n = g.addNode({
                id: nodeId("Interpolation", LANGUAGE, at.node.id, i),
                layer: "semantic",
                language: LANGUAGE,
                type: "Interpolation",
                file: t.file,
                loc: locOf(g.node(at.node.id)),
                props: {
                    variable: h.name?.replace(/^\{\{|\}\}$/g, "") ?? undefined,
                    quoting: at.quoting,
                    context: at.context,
                    breakout: at.breakout,
                    precision: g.props(at.node.id).precision,
                },
            });
            g.addEdge("DERIVED_FROM", n, at.node.id);
            interpolated.add(at.node.id);
            return h.name && h.from ? [{ id: n, name: h.name, from: h.from }] : [];
        });
        const root: ShellRoot = { owner: id, file: t.file, result, target: { depth, isolated, holes } };
        world.files.set(id, { root: result.root, shifts: false });
        parsed.push(root);
        index.set(result.root, all.length);
        calls.push([]);
        all.push(analyse(g, root, interpolated, world));
        return { id };
    }
}
const targetId = (t: Target) => nodeId(t.type, "config", t.file, t.key, t.dir);
/** A configuration file's File node, added when nothing else put it in the graph. */
function configFile(g: Graph, path: string, text: string): string {
    const id = nodeId("File", path);
    if (g.nodes.has(id)) return id;
    g.addNode({
        id,
        layer: "repository",
        language: formatOf(path),
        type: "File",
        file: path,
        loc: locator(text)(0, text.length),
        name: path,
    });
    const repo = nodeId("Repository", "repository");
    if (g.nodes.has(repo)) g.addEdge("CONTAINS", repo, id, { idx: g.out(repo, "CONTAINS").length });
    return id;
}
/** What `World.files`, `starts` and `modes` know a root by: its path, or the node of a configured script. */
const keyOf = (r: { owner: string; file: string }) => (/^(BuildTarget|Hook)_/.test(r.owner) ? r.owner : r.file);

function analyse(g: Graph, r: ShellRoot, interpolated: Set<string>, world: World) {
    const all = r.result.nodes;
    const root = all[0];
    const kidMap = new Map<ShellNode, ShellNode[]>();
    for (const n of all) if (n.parent) kidMap.set(n.parent, [...(kidMap.get(n.parent) ?? []), n]);
    const kids = (n: ShellNode, key: string) => (kidMap.get(n) ?? []).filter((k) => k.key === key);
    const kid = (n: ShellNode, key: string): ShellNode | undefined => kids(n, key)[0];
    // A `${{ }}` placeholder is never a name: the name is computed (no definition, no read).
    const lit = (n: ShellNode | undefined) =>
        n?.type === "Lit" && !interpolated.has(n.id) ? String(n.native.value) : undefined;
    /** The static text of a word (literal and quoted parts only), else null. */
    const text = (w: ShellNode): string | null => {
        let t = "";
        for (const p of kids(w, "parts")) {
            if (interpolated.has(p.id)) return null;
            if (p.type === "Lit" || p.type === "SglQuoted") t += String(p.native.value);
            else if (p.type === "DblQuoted") {
                const inner = text(p);
                if (inner === null) return null;
                t += inner;
            } else return null;
        }
        return interpolated.has(w.id) ? null : t;
    };
    /** A word with a `"$@"`, `$*` or `"${a[@]}"` part: it expands to any number of words. */
    const spreads = (w: ShellNode): boolean =>
        kids(w, "parts").some((p) => {
            if (p.type === "DblQuoted") return spreads(p);
            const ix = kid(p, "index");
            const all = (t: string | null | undefined) => t === "@" || t === "*";
            return p.type === "ParamExp" && !p.native.length && (all(lit(kid(p, "param"))) || (!!ix && all(text(ix))));
        });
    // The highest `$N` the script reads: `set --` defines (or unsets) `$1` up to it.
    const maxPos = Math.max(
        0,
        ...all
            .filter((n) => n.type === "ParamExp")
            .map((n) => Number(lit(kid(n, "param")) ?? 0))
            .filter((x) => Number.isInteger(x))
    );
    const procId = nodeId("ShellProcess", LANGUAGE, root.id, "script");
    const cmdId = (n: ShellNode) => nodeId("ShellCommand", LANGUAGE, n.id, "");
    // A shell file, or an inline script: its working directory (relative to the workspace = the repository root; "?"
    // when computed or absolute) and, in a composite action, the action's directory ($GITHUB_ACTION_PATH).
    const self = g.node(r.owner).type === "Script" ? null : world.files.get(keyOf(r))!;
    const wd = self ? null : (g.props(r.owner).workingDirectory as string | null | undefined);
    const start = startDirectory(wd);
    const actionDir = !self && /(^|\/)action\.ya?ml$/.test(r.file) ? posix.dirname(r.file) : null;

    // Functions, in source order; `shift` / `set --` in a body moves arguments between positional parameters.
    const fns: Fn[] = all
        .filter((n) => n.type === "FuncDecl" && lit(kid(n, "name")))
        .map((decl) => {
            const name = lit(kid(decl, "name"))!;
            return { name, decl, id: nodeId("ShellFunction", LANGUAGE, decl.id, name), shifts: false };
        });
    for (const n of all) {
        const [w, ...ws] = n.type === "CallExpr" ? kids(n, "args").map(text) : [];
        // `set` moves them only with operands (`set -- a b`, `set a`), not as `set -e` / `set -o pipefail`.
        const sets = ws.some(
            (x, i) => x === null || x === "--" || (!/^[-+]/.test(x) && !/^[-+]o$/.test(ws[i - 1] ?? ""))
        );
        if (w !== "shift" && !(w === "set" && sets)) continue;
        let f: ShellNode | null = n.parent;
        while (f && f.type !== "FuncDecl") f = f.parent;
        const fn = fns.find((x) => x.decl === f);
        if (fn) fn.shifts = true;
        else if (self) self.shifts = true;
    }
    const byName = new Map<string, Fn[]>();
    for (const f of fns) {
        byName.set(f.name, [...(byName.get(f.name) ?? []), f]);
        world.fns.set(f.id, f);
    }
    // Functions callees first (post-order of the names each body calls), so that a call binds the summary of the
    // same pass; only recursion waits for the next pass.
    const calledIn = new Map<ShellNode, Fn[]>();
    for (const n of all) {
        const w = n.type === "CallExpr" ? kids(n, "args")[0] : undefined;
        const to = w && byName.get(text(w) ?? "");
        let f = n.parent;
        while (f && f.type !== "FuncDecl") f = f.parent;
        if (to && f) calledIn.set(f, [...(calledIn.get(f) ?? []), ...to]);
    }
    const ordered: Fn[] = [];
    const visited = new Set<Fn>();
    const post = (f: Fn) => {
        if (visited.has(f)) return;
        visited.add(f);
        calledIn.get(f.decl)?.forEach(post);
        ordered.push(f);
    };
    fns.forEach(post);
    return { run, commitNodes };

    function commitNodes(res: ReturnType<typeof run>, limit: boolean) {
        if (limit) res.limits.add(root);
        const repo = nodeId("Repository", "repository");
        for (const n of res.nodes.values()) {
            if (g.nodes.has(n.id)) continue;
            g.addNode(n);
            // A file an interpreter runs, not otherwise in the graph: contained by the repository, after the others.
            if (n.type === "File" && g.nodes.has(repo))
                g.addEdge("CONTAINS", repo, n.id, { idx: g.out(repo, "CONTAINS").length });
        }
        // The AST rows' `name` is left to this layer: the variable read or assigned, the command or function name.
        for (const [id, name] of res.names) g.nodes.get(id)!.name = name;
        for (const n of res.limits) {
            const a = g.node(n.id);
            shellDiagnostic(
                g,
                r.file,
                n.id,
                locOf(a),
                "SHELL_ANALYSIS_LIMIT",
                n === root
                    ? "Function or script summaries did not stabilise within the pass bound; flows may be missing"
                    : "Loop did not reach a fixed point within the iteration bound; flows may be missing",
                "warning"
            );
        }
    }

    /** One pass over every function body, then the script, using the callee summaries of the previous pass. */
    function run(prev: Map<string, Summary>) {
        const nodes = new Map<string, NodeInit>();
        const edges = new Map<
            string,
            { rel: Rel; from: string; to: string; key?: string; props?: Record<string, unknown> }
        >();
        const names = new Map<string, string>();
        const limits = new Set<ShellNode>();
        const free = new Map<string, FreeRead>();
        const commands = new Map<string, CommandInfo>();
        const varIds = new Map<string, string>();
        const fnUse = new Map<string, { implicit: Set<string>; params: Set<string>; stdout: Lazy; stdin: Lazy }>();
        const summaries = new Map<string, Summary>();
        const flags: Record<string, true> = {};
        const script: Body = { fn: null, owner: procId, ast: root };
        const calls: Invocation[] = [];
        const scriptParams = new Set<string>();
        const starts = self ? (world.starts.get(keyOf(r)) ?? []) : [start];
        // Functions of the files this root sources (anywhere: flow-insensitive), callable like its own.
        const sourcedFns = new Map<string, string[]>();
        for (const p of world.sourced.get(root.id) ?? [])
            for (const [name, id] of prev.get(world.files.get(p)!.root)?.functions ?? [])
                if (!byName.has(name) && !sourcedFns.get(name)?.includes(id))
                    sourcedFns.set(name, [...(sourcedFns.get(name) ?? []), id]);

        /** A callee's summary: of this pass when already analysed (callees first), else of the previous one. */
        const sumOf = (id: string) => summaries.get(id) ?? prev.get(id);
        const sem = (
            type: string,
            ast: ShellNode,
            qual: string,
            props: Record<string, unknown> = {},
            name?: string
        ) => {
            const id = nodeId(type, LANGUAGE, ast.id, qual);
            const had = nodes.get(id);
            if (had) {
                Object.assign(had.props, props);
                return id;
            }
            const a = g.node(ast.id);
            const precision = g.props(ast.id).precision;
            if (precision) props.precision = precision;
            nodes.set(id, {
                id,
                layer: "semantic",
                language: LANGUAGE,
                type,
                file: a.file,
                loc: locOf(a),
                name,
                props,
            });
            edge("DERIVED_FROM", id, ast.id);
            return id;
        };
        function edge(rel: Rel, from: string, to: string, props?: Record<string, unknown>, key?: string) {
            const k = `${rel}\0${from}\0${to}\0${key}\0${JSON.stringify(props)}`;
            if (!edges.has(k)) edges.set(k, { rel, from, to, key, props });
        }
        const unsure = new Set<string>(); // call sites whose bindings are all possible (see invoke)
        const flow = (from: string, to: string, p: FlowProps) => {
            const { kind, via, ...rest } = p;
            delete rest.certainty;
            const certainty = p.certainty ?? (p.site !== undefined && unsure.has(p.site) ? "possible" : undefined);
            const k = `FLOWS_TO\0${from}\0${to}\0${JSON.stringify({ kind, via, ...rest })}`;
            const had = edges.get(k);
            if (had) {
                if (certainty) had.props!.certainty = certainty; // a later loop iteration can only weaken it
                return;
            }
            edges.set(k, {
                rel: "FLOWS_TO",
                from,
                to,
                props: { kind, certainty: certainty ?? "definite", via, ...rest },
            });
        };
        const fixed = (id: string): Lazy => ({ id, made: true, get: () => id });
        const stream = (owner: string, ast: ShellNode, which: string, o: { log?: true; weak?: true } = {}): Lazy => {
            const id = nodeId("StandardStream", LANGUAGE, ast.id, which);
            const l: Lazy = {
                id,
                made: nodes.has(id),
                ...o,
                get: () => {
                    if (!l.made) {
                        sem("StandardStream", ast, which, { stream: which }, which);
                        edge("DECLARES", owner, id, undefined, which);
                        l.made = true;
                    }
                    return id;
                },
            };
            return l;
        };

        sem("ShellProcess", root, "script", { kind: "script" });
        // Not CONTAINed by the Script (whose CONTAINS is its AST root only): found through DERIVED_FROM its root.
        const stderr = stream(procId, root, "stderr", { log: true });

        // Function bodies: analysed once each, from an empty state (every name is the caller's: ImplicitInput).
        for (const fn of ordered) {
            const use = {
                implicit: new Set<string>(),
                params: new Set<string>(),
                stdout: stream(fn.id, fn.decl, "stdout"),
                stdin: stream(fn.id, fn.decl, "stdin"),
            };
            fnUse.set(fn.id, use);
            sem("ShellFunction", fn.decl, fn.name, {}, fn.name);
            names.set(fn.decl.id, fn.name);
            const c: Ctx = {
                body: { fn, owner: fn.id, ast: fn.decl },
                process: fn.id,
                io: { stdout: use.stdout, stderr, stdin: use.stdin },
                ret: { s: null },
                reader: null,
            };
            const s = new St();
            s.cwd = "unknown"; // relative to the caller's directory, which differs per call
            const body = kid(fn.decl, "body");
            if (body) stmt(body, s, c);
            const end = c.ret.s ? St.merge(c.ret.s, s) : s;
            summaries.set(fn.id, {
                assigns: assigned(end),
                implicit: [...use.implicit].sort(),
                params: [...use.params].sort(),
                stdout: use.stdout.made,
                stdin: use.stdin.made,
                ...effects(end),
            });
        }

        // The script.
        const top = {
            stdout: stream(procId, root, "stdout", { log: true }),
            stdin: stream(procId, root, "stdin", { weak: true }),
        };
        const c: Ctx = {
            body: script,
            process: procId,
            io: { stdout: top.stdout, stderr, stdin: top.stdin },
            ret: { s: null },
            reader: null,
        };
        const s = new St();
        // Variables the step's YAML `env:` puts in the process environment are exported: reassigned without `export`,
        // they still pass to child processes (bash keeps the export attribute of inherited variables).
        if (!self) {
            for (const name of world.stepEnv.get(r.owner) ?? []) s.exported.add(name);
        }
        // A configured script's computed parts: a variable of its environment, or a parameter the tool gives it.
        for (const h of r.target?.holes ?? [])
            if (h.from === "param") flow(param(h.name, c), h.id, { kind: "interpolate", via: "REACHES" });
            else
                free.set(`${h.id}\0`, {
                    name: h.name,
                    node: h.id,
                    site: null,
                    process: procId,
                    command: null,
                    kind: "interpolate",
                });
        stmts(kids(root, "stmts"), s, c);
        const end = c.ret.s ? St.merge(c.ret.s, s) : s;
        sem("ShellProcess", root, "script", { ...flags });
        if (r.target) edge("EXECUTES", r.owner, procId);
        if (self) file(end);

        const api: ShellAnalysis = {
            root: root.id,
            owner: r.owner,
            file: r.file,
            process: procId,
            free: [...free.values()],
            commands: [...commands.values()],
            functions: fns.map((f) => {
                const sum = summaries.get(f.id)!;
                return {
                    id: f.id,
                    name: f.name,
                    ast: f.decl.id,
                    implicit: sum.implicit,
                    assigns: sum.assigns.map(([n]) => n),
                    params: sum.params,
                };
            }),
            final: Object.fromEntries(
                varNames(end)
                    .sort()
                    .map((n) => [n, reaching(end, n)])
            ),
            exported: [...end.exported].sort(),
        };
        return { nodes, edges, names, limits, summaries, api, calls };

        /** A shell file: its summary for the commands that run or source it, and the values of its free reads. */
        function file(end: St) {
            const implicit = [...new Set([...free.values()].map((f) => f.name))].filter(
                (n) => !isFixedRunnerVariable(n)
            );
            const functions = new Map<string, string>(fns.map((f) => [`${f.name}\0${f.id}`, f.id]));
            for (const [name, ids] of sourcedFns) for (const id of ids) functions.set(`${name}\0${id}`, id);
            summaries.set(root.id, {
                assigns: assigned(end),
                implicit: implicit.sort(),
                params: [...scriptParams].sort(),
                stdout: top.stdout.made,
                stdin: top.stdin.made,
                functions: [...functions].sort().map(([k, id]) => [k.split("\0")[0], id]),
                ...effects(end),
            });
            // A file executed (or run by no analysed command) inherits an environment; a sourced one reads its
            // caller's variables. Runner variables come from the runner either way.
            const modes = world.modes.get(keyOf(r)) ?? [];
            const env = !modes.length || modes.includes("execute");
            for (const f of free.values()) {
                const from: [string, string][] = [];
                // A container has only the variables given to it.
                if (RUNNER_VARIABLES.has(f.name) && !r.target?.isolated) from.push([runner(f.name), "RUNNER"]);
                if (!isFixedRunnerVariable(f.name)) {
                    if (env) from.push([entry("EnvironmentEntry", f.name), "INHERITS"]);
                    if (modes.includes("source")) from.push([entry("ImplicitInput", f.name), "REACHES"]);
                }
                for (const [id, via] of from)
                    flow(id, f.node, {
                        kind: f.kind ?? "value",
                        certainty: from.length > 1 || f.certainty ? "possible" : undefined,
                        via,
                        ...(via === "REACHES" ? {} : { channel: "environment" }),
                        ...(f.site ? { call: "enter" as const, site: f.site } : {}),
                    });
            }
        }
        function entry(type: "EnvironmentEntry" | "ImplicitInput", name: string) {
            const id = sem(type, root, name, type === "ImplicitInput" ? { context: "shell" } : {}, name);
            edge("DECLARES", procId, id, undefined, name);
            return id;
        }

        // ---- identities ----
        function variable(name: string, s: St, c: Ctx, at: ShellNode) {
            const scope = c.body.fn && s.locals.has(name) ? c.body.fn.id : procId;
            const k = `${scope}\0${name}`;
            let id = varIds.get(k);
            if (!id) {
                id = sem("ShellVariable", at, k, { scope: scope === procId ? "program" : "function-local" }, name);
                edge("DECLARES", scope, id, undefined, name);
                varIds.set(k, id);
            }
            return id;
        }
        function param(index: string, c: Ctx) {
            const b = index === "0" || SPECIAL.has(index) ? script : c.body;
            const name = index.startsWith("{{") ? index : `$${index}`;
            const id = sem("ShellParameter", b.ast, index, { index }, name);
            edge("DECLARES", b.owner, id, undefined, name);
            (b.fn ? fnUse.get(b.fn.id)!.params : scriptParams).add(index);
            return id;
        }
        function implicit(fn: Fn, name: string) {
            const id = sem("ImplicitInput", fn.decl, name, { context: "shell" }, name);
            edge("DECLARES", fn.id, id, undefined, name);
            fnUse.get(fn.id)!.implicit.add(name);
            return id;
        }
        function runner(name: string) {
            const n = runnerVariable(name);
            if (!g.nodes.has(n.id)) nodes.set(n.id, n);
            return n.id;
        }

        // ---- values ----
        /** Flows from the definitions `ds` of `name` into `to`. ENTRY: the function's ImplicitInput, or a free read. */
        function reach(ds: Def[], to: string, name: string, c: Ctx, p: Omit<FlowProps, "kind"> & { kind?: FlowKind }) {
            const sure = ds.length === 1 && ds[0].value && (ds[0] !== ENTRY || c.body.fn !== null) && !p.certainty;
            for (const d of ds) {
                if (!d.value) continue;
                let from = d.id;
                if (d === ENTRY) {
                    if (!c.body.fn) {
                        const site = p.site ?? null;
                        const k = `${to}\0${site}`;
                        const kind = (p.kind ?? d.kind) === "value" ? undefined : (p.kind ?? d.kind);
                        // A later loop iteration can only weaken it.
                        const weak = ds.length > 1 || p.certainty || free.get(k)?.certainty ? "possible" : undefined;
                        free.set(k, {
                            name,
                            node: to,
                            site,
                            process: c.process,
                            command: c.reader,
                            kind,
                            certainty: weak,
                        });
                        continue;
                    }
                    from = implicit(c.body.fn, name);
                }
                flow(from, to, { ...p, kind: p.kind ?? d.kind, certainty: sure ? undefined : "possible" });
            }
        }
        function read(name: string, at: ShellNode, s: St, c: Ctx, kind?: FlowKind, certainty?: "possible") {
            names.set(at.id, name);
            edge("READS", c.reader ?? c.process, variable(name, s, c, at), { access: at.id });
            reach(s.defs(name), at.id, name, c, { kind, certainty, via: "REACHES" });
        }
        function write(name: string, at: ShellNode, s: St, c: Ctx, d: Def, kill: boolean, extra?: object) {
            edge("WRITES", c.reader ?? c.process, variable(name, s, c, at), { access: at.id, ...extra });
            s.def(name, d, kill);
        }

        /** A positional or special parameter read: the body's own ShellParameter, or what `set --` made it. */
        function positional(name: string, to: string, s: St, c: Ctx, p: Omit<FlowProps, "via"> & { via?: string }) {
            const key = `$${name === "*" ? "@" : name}`;
            if (!/^([1-9]\d*|[@*])$/.test(name) || !s.vars.has(key))
                return flow(param(name, c), to, { via: "REACHES", ...p });
            const ds = s.defs(key);
            const sure = ds.length === 1 && ds[0].value && !p.certainty && !"@*".includes(name);
            for (const d of ds)
                if (d.value)
                    flow(d === ENTRY ? param(name, c) : d.id, to, {
                        via: "REACHES",
                        ...p,
                        certainty: sure ? undefined : "possible",
                    });
        }
        /** `set -- words`: word i is `$i+1` (after a `"$@"`-like word, any later position), `$@` is all of them. */
        function setPositional(ops: ShellNode[], s: St, c: Ctx) {
            const ds = ops.map((w): Def => ({ id: w.id, kind: "value", value: expr(w, s, c, true) }));
            const from = ops.findIndex(spreads);
            for (let j = 1; j <= Math.max(maxPos, ops.length); j++) {
                const at = from >= 0 && j > from ? [...ds.slice(from), UNSET] : [ds[j - 1] ?? UNSET];
                s.vars.set(`$${j}`, new Map(at.map((d) => [d.id, d])));
            }
            s.vars.set("$@", new Map((ds.length ? ds : [UNSET]).map((d) => [d.id, d])));
        }
        /** `shift [N]` after `set --`: `$j` is one of the later ones (N not tracked). */
        function shiftPositional(s: St) {
            const top = Math.max(0, ...[...s.vars.keys()].filter((k) => /^\$\d+$/.test(k)).map((k) => +k.slice(1)));
            for (let j = 1; j <= top; j++) {
                const m = new Map<string, Def>();
                for (let k = j + 1; k <= top; k++) for (const d of s.defs(`$${k}`)) m.set(d.id, d);
                s.vars.set(`$${j}`, m.size ? m : new Map([[UNSET.id, UNSET]]));
            }
        }

        /** Adds the flows into a word-like node; true when it carries more than constant text. */
        function expr(n: ShellNode, s: St, c: Ctx, split = false): boolean {
            switch (n.type) {
                case "Word":
                case "DblQuoted": {
                    const parts = kids(n, "parts");
                    const dyn = parts.map((p) => expr(p, s, c));
                    if (!dyn.some(Boolean) && !interpolated.has(n.id)) return false;
                    const kind = parts.length === 1 ? "value" : "interpolate";
                    for (const p of parts) {
                        const sp = split && n.type === "Word" && SPLITS.has(p.type) ? true : undefined;
                        flow(p.id, n.id, { kind, via: "SON", split: sp });
                    }
                    return true;
                }
                case "ParamExp":
                    paramExp(n, s, c);
                    return true;
                case "CmdSubst":
                case "ProcSubst": {
                    const out = n.type === "CmdSubst" || n.native.op !== ProcessOut;
                    sub(n, n.type === "CmdSubst" ? "substitution" : "process-substitution", s, c, (c2, s2) => {
                        const o = out ? stream(c2.process, n, "stdout") : null;
                        if (out) c2.io.stdout = o;
                        else c2.io.stdin = null; // `>(cmd)`: its input is what the command writes to the path
                        stmts(kids(n, "stmts"), s2, c2);
                        if (o?.made) flow(o.id, n.id, { kind: "value", certainty: "possible", via: "STDOUT" });
                    });
                    return true;
                }
                case "ArithmExp": {
                    const x = kid(n, "x");
                    if (!x || !arith(x, s, c)) return interpolated.has(n.id);
                    flow(x.id, n.id, { kind: "transform", via: "SON" });
                    return true;
                }
            }
            return interpolated.has(n.id); // Lit, SglQuoted, ExtGlob, BraceExp: constant text
        }

        function paramExp(n: ShellNode, s: St, c: Ctx) {
            const name = lit(kid(n, "param"));
            if (!name) return;
            names.set(n.id, name);
            const nat = n.native as { excl?: boolean; length?: boolean; exp?: { op: number } | null } & Record<
                string,
                unknown
            >;
            const part = (key: string, kind: FlowKind, certainty?: "possible") => {
                for (const w of kids(n, key)) if (expr(w, s, c)) flow(w.id, n.id, { kind, certainty, via: "SON" });
            };
            part("index", "selector");
            let kind: FlowKind | undefined;
            let certainty: "possible" | undefined;
            const op = nat.exp?.op;
            if (nat.excl)
                kind = "selector"; // `${!X}`: X names the variable read (value unknown)
            else if (nat.length) kind = "size";
            else if (op !== undefined) {
                kind = SELECT.has(op) ? "select" : "transform";
                certainty = SELECT.has(op) ? "possible" : undefined;
                part("exp.word", kind, certainty);
            } else if (nat.repl || nat.slice) {
                kind = "transform";
                for (const k of ["repl.orig", "repl.with", "slice.offset", "slice.length"]) part(k, kind);
            } else if (kid(n, "index") && !["@", "*"].includes(text(kid(n, "index")!) ?? "")) kind = "member";
            if (POSITIONAL.test(name) || SPECIAL.has(name))
                return positional(name, n.id, s, c, { kind: kind ?? "value", certainty });
            read(name, n, s, c, kind, certainty);
            if (op === PE.AssignUnset || op === PE.AssignUnsetOrNull)
                write(name, n, s, c, { id: n.id, kind: "select", value: true }, false);
        }

        /** Arithmetic: operands -> operation (transform); assignments define the variable. */
        function arith(n: ShellNode, s: St, c: Ctx): boolean {
            const x = kid(n, "x");
            const y = kid(n, "y");
            const op = n.native.op as number;
            const target = x && arithName(x);
            if (n.type === "Word") {
                const name = arithName(n);
                if (!name) return expr(n, s, c);
                read(name, n, s, c);
                return true;
            }
            if (n.type === "BinaryArithm" && ARITH_ASSIGN.has(op) && target) {
                if (op !== BA.Assgn && arith(x!, s, c)) flow(x!.id, n.id, { kind: "transform", via: "SON" });
                if (y && arith(y, s, c))
                    flow(y.id, n.id, { kind: op === BA.Assgn ? "value" : "transform", via: "SON" });
                write(target, n, s, c, { id: n.id, kind: "value", value: true }, true);
                return true;
            }
            if (!["BinaryArithm", "UnaryArithm", "ParenArithm"].includes(n.type)) return false;
            let dyn = false;
            for (const o of [x, y])
                if (o && arith(o, s, c)) {
                    flow(o.id, n.id, { kind: n.type === "ParenArithm" ? "value" : "transform", via: "SON" });
                    dyn = true;
                }
            if (n.type === "UnaryArithm" && (op === UA.Inc || op === UA.Dec) && target) {
                write(target, n, s, c, { id: n.id, kind: "value", value: true }, true);
                return true;
            }
            return dyn;
        }
        function arithName(w: ShellNode) {
            const parts = kids(w, "parts");
            const t = parts.length === 1 && !interpolated.has(parts[0].id) ? lit(parts[0]) : undefined;
            return w.type === "Word" && t && NAME.test(t) ? t : undefined;
        }

        /** `NAME=value`, `NAME[i]=v`, `NAME+=v`, `NAME=(a b)`; into `env` for a command-local assignment. */
        function assign(a: ShellNode, s: St, c: Ctx, env?: St): { name: string; dyn: boolean } | null {
            const name = lit(kid(a, "name"));
            if (name) names.set(a.id, name);
            const idx = kid(a, "index");
            let dyn = false;
            if (idx && expr(idx, s, c)) flow(idx.id, a.id, { kind: "selector", via: "SON" });
            const v = kid(a, "value");
            if (v && expr(v, s, c)) {
                flow(v.id, a.id, { kind: "value", via: "SON" });
                dyn = true;
            }
            const arr = kid(a, "array");
            if (arr) {
                for (const e of kids(arr, "elems")) {
                    const w = kid(e, "value");
                    if (!w || !expr(w, s, c)) continue;
                    flow(w.id, e.id, { kind: "value", via: "SON" });
                    flow(e.id, arr.id, { kind: "interpolate", via: "SON" });
                    dyn = true;
                }
                if (dyn) flow(arr.id, a.id, { kind: "value", via: "SON" });
            }
            if (!name) return null; // a computed name: its value goes to no known variable
            const kill = !a.native.append && !idx;
            write(name, a, env ?? s, c, { id: a.id, kind: "value", value: true }, kill, env && { commandLocal: true });
            return { name, dyn };
        }

        // ---- control flow ----
        function stmts(list: ShellNode[], s: St, c: Ctx) {
            for (const n of list) {
                if (s.dead) return;
                stmt(n, s, c);
            }
        }
        function stmt(n: ShellNode, s: St, c: Ctx): void {
            const cmd = kid(n, "cmd");
            const id = cmd && COMMANDS.has(cmd.type) ? cmdId(cmd) : null;
            const io = redirects(kids(n, "redirs"), s, { ...c, reader: id }, id ?? c.process);
            const cc = { ...c, io };
            if (n.native.background) return void sub(n, "background", s, cc, (c2, s2) => cmd && command(cmd, s2, c2));
            if (cmd) return command(cmd, s, cc);
            // `$(< file)`: the file's content is the substitution's output.
            if (n.parent?.type === "CmdSubst" && io.stdin && io.stdin !== c.io.stdin && io.stdout)
                flow(io.stdin.get(), io.stdout.get(), { kind: "value", via: "STDOUT" });
        }
        function redirects(rs: ShellNode[], s: St, c: Ctx, owner: string): Io {
            const io = { ...c.io };
            for (const r of rs) {
                const op = r.native.op as number;
                const fd = lit(kid(r, "n"));
                const w = kid(r, "word");
                if (op === RO.Hdoc || op === RO.DashHdoc) {
                    const h = kid(r, "hdoc");
                    io.stdin = h && expr(h, s, c) ? fixed(h.id) : null; // a constant body replaces stdin too
                    continue;
                }
                if (!w) continue;
                const path = text(w);
                if (op === RO.DplOut) {
                    if (path === "2" && fd !== "2") io.stdout = io.stderr;
                    else if (path === "1" && fd === "2") io.stderr = io.stdout;
                    else if (path === "-") io[fd === "2" ? "stderr" : "stdout"] = null;
                    continue;
                }
                const dyn = expr(w, s, c, true);
                if (op === RO.WordHdoc) {
                    io.stdin = dyn ? fixed(w.id) : null;
                    continue;
                }
                if (op === RO.RdrIn) {
                    const f = sem("FileRead", r, "", { path, fd: fd ?? "0" });
                    edge("DECLARES", owner, f, undefined, "redirect");
                    if (dyn) flow(w.id, f, { kind: "selector", via: "REDIRECT" });
                    io.stdin = fixed(f);
                    continue;
                }
                const both = [RO.RdrAll, RO.AppAll, RO.RdrAllClob, RO.AppAllClob].includes(op as never);
                if (!both && ![RO.RdrOut, RO.AppOut, RO.ClbOut, RO.AppClob].includes(op as never)) continue;
                const append = [RO.AppOut, RO.AppClob, RO.AppAll, RO.AppAllClob].includes(op as never);
                let sink: Lazy | null;
                if (path === "/dev/null") sink = null;
                else if (path === "/dev/stderr") sink = io.stderr;
                else if (path === "/dev/stdout") sink = io.stdout;
                else {
                    const f = sem("FileWrite", r, "", {
                        path,
                        append,
                        fd: both ? "1,2" : (fd ?? "1"),
                        target: fileCommand(w, s),
                    });
                    edge("DECLARES", owner, f, undefined, "redirect");
                    if (dyn) flow(w.id, f, { kind: "selector", via: "REDIRECT" });
                    sink = fixed(f);
                }
                if (both) io.stdout = io.stderr = sink;
                else if (fd === "2") io.stderr = sink;
                else if (fd === undefined || fd === "1") io.stdout = sink;
            }
            return io;
        }
        /** `$GITHUB_WORKSPACE/rest` or `$GITHUB_ACTION_PATH/rest` as text: the variable not reassigned, the rest
         * static. Else null. */
        function anchored(w: ShellNode, s: St): string | null {
            const [p, ...more] = kids(w, "parts").flatMap((x) => (x.type === "DblQuoted" ? kids(x, "parts") : [x]));
            const name =
                p?.type === "ParamExp" && (kidMap.get(p) ?? []).length === 1 ? lit(kid(p, "param")) : undefined;
            if (!name || !["GITHUB_WORKSPACE", "GITHUB_ACTION_PATH"].includes(name) || interpolated.has(p.id))
                return null;
            const ds = s.defs(name);
            if (ds.length !== 1 || ds[0] !== ENTRY || p.native.excl || p.native.length) return null;
            let t = `$${name}`;
            for (const m of more) {
                if (interpolated.has(m.id) || (m.type !== "Lit" && m.type !== "SglQuoted")) return null;
                t += String(m.native.value);
            }
            return t;
        }
        /** The RunnerVariable when `w` is exactly `$NAME`, `"$NAME"` or `${NAME}` of a file command not reassigned. */
        function fileCommand(w: ShellNode, s: St): string | undefined {
            let parts = kids(w, "parts");
            if (parts.length === 1 && parts[0].type === "DblQuoted") parts = kids(parts[0], "parts");
            const p = parts.length === 1 && parts[0].type === "ParamExp" ? parts[0] : null;
            const name = p && (kidMap.get(p) ?? []).length === 1 ? lit(kid(p, "param")) : undefined;
            if (!p || !name || !FILE_COMMANDS.includes(name) || p.native.excl || p.native.length) return;
            const ds = s.defs(name);
            return ds.length === 1 && ds[0] === ENTRY ? runner(name) : undefined;
        }

        function sub(ast: ShellNode, kind: string, s: St, c: Ctx, body: (c: Ctx, s: St) => void) {
            const id = sem("ShellProcess", ast, kind, { kind });
            edge("CONTAINS", c.process, id);
            body({ ...c, process: id, reader: null, ret: { s: null }, io: { ...c.io }, loop: undefined }, s.copy());
        }
        /** To a fixed point: the head state merges the end of each iteration and every `continue`; the exit state
         * is the head state plus every `break`. */
        function loop(n: ShellNode, s: St, c: Ctx, body: (x: St, c: Ctx) => void) {
            const jumps: Jumps = { brk: null, cont: null, outer: c.loop };
            for (let i = 0; ; i++) {
                const x = s.copy();
                jumps.cont = null;
                body(x, { ...c, loop: jumps });
                const m = St.merge(s, jumps.cont ? St.merge(x, jumps.cont) : x);
                if (m.key() === s.key()) break;
                s.replace(m);
                if (i >= LOOP_LIMIT) {
                    limits.add(n);
                    break;
                }
            }
            if (jumps.brk) s.replace(St.merge(s, jumps.brk));
        }
        function ifc(n: ShellNode, s: St, c: Ctx): St {
            const conds = kids(n, "cond");
            if (!conds.length) {
                stmts(kids(n, "then"), s, c); // a plain `else`
                return s;
            }
            stmts(conds, s, c);
            const t = s.copy();
            narrow(conds.at(-1), t, true);
            stmts(kids(n, "then"), t, c);
            narrow(conds.at(-1), s, false);
            const el = kid(n, "else");
            return St.merge(t, el ? ifc(el, s.copy(), c) : s);
        }
        function test(x: ShellNode | undefined, at: ShellNode, s: St, c: Ctx) {
            if (!x) return;
            if (x.type !== "Word") for (const k of kidMap.get(x) ?? []) test(k, at, s, c);
            else if (expr(x, s, c)) flow(x.id, at.id, { kind: "predicate", via: "CONDITION" });
        }

        // Narrowing (a fail-closed check): on the branch where a test is known to hold, a variable it compares with a
        // constant word is that constant (no value), and one it matches against an anchored regular expression keeps
        // its value through the test's operand word, so the path shows the check (the rules judge the pattern).
        /** The variable a test operand names: `$X` or `"$X"`, without index or modifier; else undefined. */
        function plainVar(w: ShellNode): string | undefined {
            let parts = kids(w, "parts");
            if (parts.length === 1 && parts[0].type === "DblQuoted") parts = kids(parts[0], "parts");
            const p = parts.length === 1 && parts[0].type === "ParamExp" ? parts[0] : null;
            if (!p || interpolated.has(p.id) || (kidMap.get(p) ?? []).length !== 1 || p.native.excl || p.native.length)
                return;
            const name = lit(kid(p, "param"));
            return name && NAME.test(name) ? name : undefined;
        }
        /** A word that matches only its own text: quoted or literal parts, no glob character unquoted (`glob`). */
        function constant(w: ShellNode, glob: boolean) {
            return (
                text(w) !== null &&
                kids(w, "parts").every((p) => p.type !== "Lit" || !glob || !/[*?[\\]/.test(String(p.native.value)))
            );
        }
        /** On the branch where statement or test `x` holds (`pos`) or fails, narrow what it checks in `s`. */
        function narrow(x: ShellNode | undefined, s: St, pos: boolean): void {
            if (!x || s.dead) return;
            const op = x.native.op as number;
            switch (x.type) {
                case "Stmt":
                    return narrow(kid(x, "cmd"), s, x.native.negated ? !pos : pos);
                case "TestClause":
                case "ParenTest":
                    return narrow(kid(x, "x"), s, pos);
                case "UnaryTest":
                    return op === UT.TsNot ? narrow(kid(x, "x"), s, !pos) : undefined;
                case "BinaryCmd":
                case "BinaryTest": {
                    const [and, or] = x.type === "BinaryCmd" ? [BC.AndStmt, BC.OrStmt] : [BT.AndTest, BT.OrTest];
                    if ((op === and && pos) || (op === or && !pos)) {
                        narrow(kid(x, "x"), s, pos);
                        narrow(kid(x, "y"), s, pos);
                    }
                    if (x.type === "BinaryCmd") return;
                    const [a, b] = [kid(x, "x"), kid(x, "y")];
                    const name = a?.type === "Word" ? plainVar(a) : undefined;
                    if (!name || b?.type !== "Word") return;
                    // A quoted part of the pattern matches literally: only an unquoted, anchored pattern is a check.
                    const re = kids(b, "parts").every((p) => p.type === "Lit") ? text(b) : null;
                    if (pos && op === BT.TsReMatch && re !== null && /^\^.*[^\\]\$$/.test(re))
                        s.def(name, { id: a!.id, kind: "value", value: true }, true);
                    else if (
                        (pos ? op === BT.TsMatch || op === BT.TsMatchShort : op === BT.TsNoMatch) &&
                        constant(b, true)
                    )
                        s.def(name, { id: b.id, kind: "value", value: false }, true);
                    return;
                }
                case "CallExpr": {
                    // `[ "$X" = word ]`, `test "$X" != word`: a string comparison, no pattern.
                    const ws = kids(x, "args");
                    const t = ws.map(text);
                    const ops = t[0] === "[" && t.at(-1) === "]" ? ws.slice(1, -1) : t[0] === "test" ? ws.slice(1) : [];
                    const cmp = ops.length === 3 ? text(ops[1]) : null;
                    const eq = cmp === "=" || cmp === "==" ? pos : cmp === "!=" ? !pos : false;
                    const name = eq && plainVar(ops[0]);
                    if (name && constant(ops[2], false))
                        s.def(name, { id: ops[2].id, kind: "value", value: false }, true);
                }
            }
        }

        function command(n: ShellNode, s: St, c: Ctx): void {
            switch (n.type) {
                case "CallExpr":
                    return call(n, s, c);
                case "DeclClause":
                    return decl(n, s, c);
                case "LetClause": {
                    const id = info(n, s, { ...c, reader: cmdId(n) }, { kind: "builtin", name: "let", at: 0 }, []);
                    for (const e of kids(n, "exprs"))
                        if (arith(e, s, { ...c, reader: id }) && !isAssign(e))
                            flow(e.id, id, { kind: "transform", via: "ARGUMENT", channel: "argument" });
                    return;
                }
                case "Block":
                    return stmts(kids(n, "stmts"), s, c);
                case "Subshell":
                    return sub(n, "subshell", s, c, (c2, s2) => stmts(kids(n, "stmts"), s2, c2));
                case "CoprocClause":
                    return sub(n, "coprocess", s, c, (c2, s2) => {
                        c2.io.stdin = c2.io.stdout = null; // its pipes are read and written elsewhere
                        const st = kid(n, "stmt");
                        if (st) stmt(st, s2, c2);
                    });
                case "TimeClause": {
                    const st = kid(n, "stmt");
                    return st && stmt(st, s, c);
                }
                case "IfClause":
                    return s.replace(ifc(n, s, c));
                case "WhileClause":
                    return loop(n, s, c, (x, c) => {
                        stmts(kids(n, "cond"), x, c);
                        stmts(kids(n, "do"), x, c);
                    });
                case "ForClause": {
                    const l = kid(n, "loop")!;
                    if (l.type === "CStyleLoop") {
                        const init = kid(l, "init");
                        if (init) arith(init, s, c);
                        return loop(n, s, c, (x, c) => {
                            const cond = kid(l, "cond");
                            if (cond && arith(cond, x, c) && !isAssign(cond))
                                flow(cond.id, l.id, { kind: "predicate", via: "CONDITION" });
                            stmts(kids(n, "do"), x, c);
                            const post = kid(l, "post");
                            if (post) arith(post, x, c);
                        });
                    }
                    const name = lit(kid(l, "name"));
                    // `for X in items`: X is each word of the items (one member at a time); no `in`: "$@".
                    if (!(l.native.inPos as { line: number } | undefined)?.line)
                        positional("@", l.id, s, c, { kind: "member" });
                    for (const w of kids(l, "items"))
                        if (expr(w, s, c, true)) flow(w.id, l.id, { kind: "member", via: "SON" });
                    return loop(n, s, c, (x, c) => {
                        if (name) {
                            names.set(l.id, name);
                            write(name, l, x, c, { id: l.id, kind: "member", value: true }, true);
                        }
                        stmts(kids(n, "do"), x, c);
                    });
                }
                case "CaseClause": {
                    const w = kid(n, "word");
                    if (w && expr(w, s, c)) flow(w.id, n.id, { kind: "predicate", via: "CONDITION" });
                    const items = kids(n, "items");
                    // With `;;` only, an item's body runs exactly when one of its patterns matched; a bare `*` matches
                    // whatever no earlier item did.
                    const exact = items.every((it) => it.native.op === CO.Break);
                    const name = exact && w ? plainVar(w) : undefined;
                    const all = (it: ShellNode) =>
                        kids(it, "patterns").some(
                            (p) =>
                                text(p) === "*" && p.type === "Word" && kids(p, "parts").every((q) => q.type === "Lit")
                        );
                    let acc = s.copy(); // no pattern matched
                    if (exact && items.some(all)) acc.dead = true;
                    for (const it of items) {
                        const ps = kids(it, "patterns");
                        for (const p of ps)
                            if (expr(p, s, c)) flow(p.id, n.id, { kind: "predicate", via: "CONDITION" });
                        const x = s.copy();
                        if (name && ps.length && ps.every((p) => constant(p, true)))
                            x.def(name, { id: ps[0].id, kind: "value", value: false }, true);
                        stmts(kids(it, "stmts"), x, c);
                        acc = St.merge(acc, x);
                    }
                    return s.replace(acc);
                }
                case "BinaryCmd": {
                    const op = n.native.op as number;
                    if (op === BC.AndStmt || op === BC.OrStmt) {
                        const x = kid(n, "x")!;
                        stmt(x, s, c);
                        const t = s.copy();
                        narrow(x, t, op === BC.AndStmt); // `y` runs when `x` held (&&) or failed (||)
                        stmt(kid(n, "y")!, t, c);
                        narrow(x, s, op === BC.OrStmt);
                        return s.replace(St.merge(s, t));
                    }
                    return pipeline(n, s, c);
                }
                case "FuncDecl": {
                    const fn = fns.find((f) => f.decl === n);
                    if (fn) edge("DECLARES", c.process, fn.id, undefined, fn.name);
                    return;
                }
                case "ArithmCmd": {
                    const x = kid(n, "x");
                    if (x && arith(x, s, c) && !isAssign(x)) flow(x.id, n.id, { kind: "predicate", via: "CONDITION" });
                    return;
                }
                case "TestClause":
                    return test(kid(n, "x"), n, s, c);
            }
        }
        /** Each element runs in its own process, with a copy of the state; stdout(i) feeds stdin(i+1). */
        function pipeline(n: ShellNode, s: St, c: Ctx) {
            const els: ShellNode[] = [];
            const flat = (x: ShellNode) => {
                const cmd = kid(x, "cmd");
                const op = cmd?.type === "BinaryCmd" ? (cmd.native.op as number) : -1;
                if ((op === BC.Pipe || op === BC.PipeAll) && !kids(x, "redirs").length && !x.native.background) {
                    flat(kid(cmd!, "x")!);
                    flat(kid(cmd!, "y")!);
                } else els.push(x);
            };
            flat(kid(n, "x")!);
            flat(kid(n, "y")!);
            let stdin = c.io.stdin;
            els.forEach((e, i) => {
                const last = i === els.length - 1;
                sub(e, "pipeline", s, c, (c2, s2) => {
                    const o = last ? c.io.stdout : stream(c2.process, e, "stdout");
                    c2.io.stdin = stdin;
                    c2.io.stdout = o;
                    stmt(e, s2, c2);
                    stdin = o?.made ? o : null;
                });
            });
        }

        // ---- commands ----
        type Classified = {
            kind: CommandKind;
            name: string | null;
            at: number;
            path?: string | null;
            op?: number; // the path operand's index in the words (a script, source or interpreter file)
            language?: string;
            evaluates?: true;
            code?: string; // what an interpreter runs instead of a file operand (node: inline code, stdin, --test …)
            preload?: string[]; // node --require / --import modules, loaded before the script (not bound)
            effects?: Effect[];
            wrappers?: string[]; // programs that run this command (`npx eslint`: npx)
            viaBuiltin?: true; // run through the `builtin` wrapper (a builtin of bash only: the effect model needs it)
        };
        function classify(words: (string | null)[]): Classified {
            const k = classifyWord(words);
            return words.slice(0, k.at).includes("builtin") ? { ...k, viaBuiltin: true } : k;
        }
        function classifyWord(words: (string | null)[]): Classified {
            let at = 0;
            // Wrappers run the next word as the command (their options and `NAME=value` words skipped).
            while (at < words.length - 1 && WRAPPERS.has(words[at] ?? "") && !/^-[vV]$/.test(words[at + 1] ?? "")) {
                at++;
                while (at < words.length - 1 && /^(-|\w+=)/.test(words[at] ?? "")) at++;
            }
            const raw = words[at];
            if (raw === null) return { kind: "dynamic", name: null, at };
            const rest = words.slice(at + 1);
            const base = posix.basename(raw);
            const operand = () => {
                const i = rest.findIndex((w) => w === null || !w.startsWith("-"));
                return { i, opts: rest.slice(0, i < 0 ? rest.length : i) as string[] };
            };
            if (byName.has(raw) || sourcedFns.has(raw)) return { kind: "function", name: raw, at };
            if (raw === "source" || raw === ".")
                return { kind: "source", name: raw, at, path: rest[0] ?? null, op: rest.length ? at + 1 : undefined };
            if (["eval", "trap", "alias"].includes(raw)) return { kind: "builtin", name: raw, at, evaluates: true };
            if (SHELLS.has(base)) {
                // `bash -c code`, `bash -s args` and a shell without a file operand evaluate code (from the operand or
                // stdin); `bash file` runs a script. `-o` / `+o` / `-O` / `+O` (also last in a group: `-eo`),
                // `--rcfile` / `--init-file` take an argument; `--` or `-` ends the options.
                let i = 0;
                let inline = false;
                for (; i < rest.length; i++) {
                    const o = rest[i];
                    if (o === "--" || o === "-") {
                        i++;
                        break;
                    }
                    if (o === null || !/^[-+]/.test(o)) break;
                    if (o.startsWith("--")) {
                        if (o === "--rcfile" || o === "--init-file") i++;
                        continue;
                    }
                    if (o[0] === "-" && /[cs]/.test(o)) inline = true;
                    if (/[oO]$/.test(o)) i++;
                }
                if (inline || i >= rest.length) return { kind: "script", name: raw, at, path: null, evaluates: true };
                return { kind: "script", name: raw, at, path: rest[i], op: at + 1 + i };
            }
            if (base === "node" || base === "nodejs") return nodeCommand(raw, at, rest);
            if (INTERPRETERS.has(base)) {
                const { i, opts } = operand();
                const inline = i < 0 || opts.some((o) => /^-(c|e|m|p|r|-eval)$/.test(o));
                const op = inline ? undefined : at + 1 + i;
                return { kind: "interpreter", name: raw, at, path: inline ? null : rest[i], op, language: base };
            }
            if ((raw.includes("/") && !raw.startsWith("/")) || SHELL_EXT.test(raw))
                return { kind: "script", name: raw, at, path: raw, op: at };
            return { kind: BUILTINS.has(raw) ? "builtin" : "external", name: raw, at };
        }
        /** `node [options] [script | -e code | -] [arguments]` (https://nodejs.org/docs/latest-v24.x/api/cli.html): the
         * options before the script, some with a separate value; -e / -p, `-`, --test, --run, --check and the
         * informational options run no script file with the arguments (I4, I6). */
        function nodeCommand(raw: string, at: number, rest: (string | null)[]): Classified {
            const cmd = (more: Partial<Classified>): Classified => ({
                kind: "interpreter",
                name: raw,
                at,
                language: posix.basename(raw),
                ...more,
            });
            const preload: string[] = [];
            const pre = () => (preload.length ? { preload } : {});
            for (let i = 0; i < rest.length; i++) {
                const o = rest[i];
                if (o === null || o === "-" || !o.startsWith("-") || o === "--") {
                    const j = o === "--" ? i + 1 : i;
                    if (o === "-") return cmd({ path: null, code: "code from standard input", ...pre() });
                    if (j >= rest.length) break;
                    return cmd({ path: rest[j], op: at + 1 + j, ...pre() });
                }
                const name = o.split("=")[0];
                const mode = NODE_MODES.get(name);
                if (mode) return cmd({ path: null, code: mode, ...pre() });
                if (!NODE_VALUE.has(name) || o.includes("=")) {
                    if (/^--(require|import)=/.test(o)) preload.push(o.slice(o.indexOf("=") + 1));
                    continue;
                }
                const v = rest[++i];
                if (["-r", "--require", "--import"].includes(name)) preload.push(v ?? "(computed)");
            }
            return cmd({ path: null, code: "code from standard input (no script operand)", ...pre() });
        }
        function info(
            n: ShellNode,
            s: St,
            c: Ctx,
            k: Classified,
            args: (string | null)[],
            env: St = s,
            local: string[] = []
        ) {
            const id = cmdId(n);
            edge("CONTAINS", c.process, id);
            const cwd = s.cwd === "unknown" || s.cwd.length > 1 || s.cwd[0] !== "." ? s.cwd : undefined;
            sem(
                "ShellCommand",
                n,
                "",
                {
                    kind: k.kind,
                    argc: args.length,
                    args,
                    path: k.path,
                    language: k.language,
                    evaluates: k.evaluates,
                    code: k.code,
                    preload: k.preload,
                    viaBuiltin: k.viaBuiltin,
                    effects: k.effects?.length ? k.effects : undefined,
                    wrappers: k.wrappers?.length ? k.wrappers : undefined,
                    cwd,
                },
                k.name ?? undefined
            );
            if (k.name) names.set(n.id, k.name);
            const exported = [...new Set([...s.exported, ...local])].sort();
            commands.set(id, {
                id,
                ast: n.id,
                process: c.process,
                kind: k.kind,
                name: k.name,
                args,
                path: k.path ?? null,
                language: k.language ?? null,
                evaluates: !!k.evaluates,
                cwd: s.cwd,
                env: Object.fromEntries(exported.map((x) => [x, reaching(env, x)])),
                effects: k.effects ?? [],
            });
            return id;
        }
        function exit(s: St, c: Ctx) {
            c.ret.s = c.ret.s ? St.merge(c.ret.s, s) : s.copy();
            s.dead = true;
        }

        function call(n: ShellNode, s: St, c0: Ctx) {
            const id = cmdId(n);
            const c = { ...c0, reader: id };
            const args = kids(n, "args");
            if (!args.length) {
                for (const a of kids(n, "assigns")) assign(a, s, c);
                return void info(n, s, c, { kind: "assignment", name: null, at: 0 }, []);
            }
            // `X=v cmd`: the assignments are in the command's environment only, never in the state after it.
            const env = s.copy();
            const local = kids(n, "assigns").flatMap((a) => assign(a, s, c, env) ?? []);
            const words = args.map(text);
            // `$GITHUB_WORKSPACE/…` / `$GITHUB_ACTION_PATH/…`: a path the runner fixes, kept as text to resolve.
            const exp = new Set([...s.exported, ...local.map((l) => l.name)]);
            const { k, tool } = semantics(
                words.map((w, i) => w ?? anchored(args[i], s)),
                args,
                s,
                exp
            );
            const rest = args.slice(k.at + 1);
            const restText = words.slice(k.at + 1);
            info(
                n,
                s,
                c,
                k,
                restText,
                env,
                local.map((l) => l.name)
            );
            const out = stream(id, n, "stdout");
            const inp = stream(id, n, "stdin");
            const toOut = () => c.io.stdout && flow(out.get(), c.io.stdout.get(), { kind: "value", via: "STDOUT" });
            const fromIn = (weak: boolean) => {
                if (!c.io.stdin || (c.io.stdin.weak && !weak)) return false;
                flow(c.io.stdin.get(), inp.get(), { kind: "value", via: "STDIN" });
                return true;
            };
            let captured = false;
            const used = new Set<ShellNode>(); // arguments whose value has another destination than the command
            const name = k.kind === "dynamic" ? null : k.name;
            let bound = false;
            if (tool) bound = configured(tool, n, args, env, s, c, [out, inp, toOut, fromIn], used, exp);
            if (k.kind === "function") {
                // One of several definitions runs: each binds on its own copy of the state, merged after.
                const after = (byName.get(name!) ?? sourcedFns.get(name!)!.map((id) => world.fns.get(id)!)).map(
                    (fn) => {
                        const x = s.copy();
                        const callee: Callee = {
                            sum: sumOf(fn.id),
                            at: fn.decl.id,
                            shifts: fn.shifts,
                            mode: "function",
                        };
                        bind(callee, n, rest, env, x, c, out, inp, toOut, fromIn);
                        return x;
                    }
                );
                s.replace(after.reduce((a, b) => St.merge(a, b)));
                rest.forEach((w) => used.add(w));
            } else if (k.op !== undefined)
                bound = invoke(k, n, args, env, s, c, [out, inp, toOut, fromIn], used, exp) || bound;
            else if (name === "echo" || name === "printf") {
                let i = 0;
                if (name === "echo") while (i < rest.length && /^-[neE]+$/.test(restText[i] ?? "")) i++;
                const target = name === "printf" && restText[0] === "-v" ? restText[1] : null;
                if (target) i = 2;
                const vals = rest.slice(i);
                const kind = name === "printf" ? "transform" : vals.length === 1 ? "value" : "interpolate";
                let dyn = false;
                for (const w of vals) {
                    used.add(w);
                    if (expr(w, s, c, true)) {
                        flow(w.id, out.get(), { kind, via: "ARGUMENT" });
                        dyn = true;
                    }
                }
                // `printf -v X`: the output is X's value, not written to stdout.
                if (target && NAME.test(target)) {
                    write(target, rest[1], s, c, { id: out.get(), kind: "value", value: true }, true);
                    captured = true;
                } else if (dyn) toOut();
            } else if (name === "read" || name === "mapfile" || name === "readarray") {
                // Options with an argument; `read -a ARR`. The targets get a part of the input each.
                const withArg = name === "read" ? "adinNptu" : "dnOsuCc";
                const targets: ShellNode[] = [];
                let computed = false; // a target named at run time (`read "$NAME"`): no definition, and no REPLY
                const target = (i: number) => {
                    if (NAME.test(restText[i] ?? "")) targets.push(rest[i]);
                    else computed ||= restText[i] === null;
                };
                for (let i = 0; i < rest.length; i++) {
                    const t = restText[i];
                    if (t?.startsWith("-") && t.length > 1) {
                        if (withArg.includes(t.at(-1)!)) {
                            if (t.at(-1) === "a" && name === "read" && rest[i + 1]) target(i + 1);
                            i++;
                        }
                        continue;
                    }
                    target(i);
                }
                const list = name === "read" ? targets : targets.slice(-1);
                fromIn(true);
                const fallback = name === "read" ? "REPLY" : "MAPFILE";
                const defs = list.length ? list.map((w) => [text(w)!, w] as const) : [[fallback, n] as const];
                for (const [t, at] of computed && !list.length ? [] : defs)
                    write(t, at, s, c, { id: inp.get(), kind: "member", value: true }, true);
            } else if (name === "cd" || name === "pushd" || name === "popd") {
                const p = rest.length ? restText[rest.length - 1] : null;
                const go = (cur: string[] | "unknown") => {
                    if (p?.startsWith("/")) return posix.normalize(p);
                    if (cur === "unknown" || p === null || p === "-" || p.startsWith("~") || p.startsWith("-"))
                        return null;
                    return posix.normalize(posix.join(cur.at(-1)!, p));
                };
                const next = name === "popd" ? null : go(s.cwd);
                if (name === "popd") s.cwd = s.cwd !== "unknown" && s.cwd.length > 1 ? s.cwd.slice(0, -1) : "unknown";
                else if (next === null) s.cwd = "unknown";
                else s.cwd = name === "pushd" && s.cwd !== "unknown" ? [...s.cwd, next] : [next];
            } else if (name === "unset") {
                if (!restText.includes("-f"))
                    rest.forEach((w, i) => {
                        const t = restText[i];
                        if (t && NAME.test(t)) write(t, w, s, c, UNSET, true, { unset: true });
                    });
            } else if (name === "set") {
                if (restText.some((t) => t === "errexit" || /^-[a-zA-Z]*e/.test(t ?? ""))) flags.errexit = true;
                if (restText.includes("pipefail")) flags.pipefail = true;
                // Operands (after `--` / `-`, or the first word not an option) replace the positional parameters.
                for (let i = 0; i < rest.length; i++) {
                    const t = restText[i];
                    const end = t === "--" || t === "-";
                    if (end || t === null || !/^[-+]/.test(t)) {
                        setPositional(rest.slice(end ? i + 1 : i), s, c);
                        break;
                    }
                    if (/^[-+][a-zA-Z]*o$/.test(t)) i++; // `-o name`
                }
            } else if (name === "shift") {
                if ([...s.vars.keys()].some((k) => k.startsWith("$"))) shiftPositional(s);
            } else if (name === "cat" || name === "tee") {
                // File operands: cat reads them to its output, tee writes its input to them.
                rest.forEach((w, i) => {
                    if (restText[i]?.startsWith("-")) return;
                    used.add(w);
                    const dyn = expr(w, s, c, true);
                    const f = sem(name === "cat" ? "FileRead" : "FileWrite", w, "", {
                        path: restText[i],
                        ...(name === "tee"
                            ? { append: restText.includes("-a"), fd: "1", target: fileCommand(w, s) }
                            : {}),
                    });
                    edge("DECLARES", id, f, undefined, "operand");
                    if (dyn) flow(w.id, f, { kind: "selector", via: "REDIRECT" });
                    if (name === "cat") flow(f, out.get(), { kind: "value", via: "STDOUT" });
                    else if (fromIn(false)) flow(inp.get(), f, { kind: "value", via: "STDOUT" });
                });
            }
            // Files a program reads or writes by a static name: a download saved by curl or wget, cp and mv, and the file
            // operands of the filters.
            const operand = (w: ShellNode, type: "FileRead" | "FileWrite", path: string) => {
                const f = sem(type, w, "", type === "FileRead" ? { path } : { path, append: false, fd: "1" });
                edge("DECLARES", id, f, undefined, "operand");
                return f;
            };
            const external = k.kind === "external" ? name! : "";
            if (external === "curl" || external === "wget") {
                const [short, long] = external === "curl" ? ["o", "--output"] : ["O", "--output-document"];
                rest.forEach((w, i) => {
                    const p = restText[i];
                    const flag = i ? restText[i - 1] : null;
                    if (!p || p === "-" || !flag || !(flag === long || new RegExp(`^-[a-zA-Z]*${short}$`).test(flag)))
                        return;
                    flow(out.get(), operand(w, "FileWrite", p), { kind: "value", via: "STDOUT" });
                });
            } else if ((external === "cp" || external === "mv") && !restText.includes(null)) {
                const files = rest.filter((_, i) => !restText[i]!.startsWith("-"));
                const [from, to] = files.map((w) => text(w)!);
                // shortcut: one file to one name; directories and several sources when a finding needs them
                const one = files.length === 2 && !restText.some((t) => /^(-[a-zA-Z]*[rRat]|--)/.test(t!));
                if (one && !to.endsWith("/") && to !== "." && to !== "..")
                    flow(operand(files[0], "FileRead", from), operand(files[1], "FileWrite", to), {
                        kind: "value",
                        via: "ARGUMENT",
                    });
            } else if (Object.hasOwn(FILE_FILTERS, external)) {
                const { valued, before = 0, script = "" } = FILE_FILTERS[external];
                const has = (l: string, t: string | null) => !!t && l.split(" ").includes(t);
                let skip = restText.some((t) => has(script, t)) ? 0 : before;
                // Not a stream of the files' text: edited in place, names or counts only, jq's --arg values.
                const other = restText.some((t) =>
                    /^(-i|--in-place|--(raw)?(arg|slurpfile|rawfile|args)|-n$)/.test(t ?? "")
                );
                const quiet =
                    external === "grep" &&
                    restText.some((t) => /^(-[a-zA-Z]*[qclL]|--(quiet|count|files))/.test(t ?? ""));
                if (!(other && ["sed", "jq"].includes(external)) && !quiet)
                    rest.forEach((w, i) => {
                        const t = restText[i];
                        if (t?.startsWith("-") || (i && has(valued, restText[i - 1])) || skip-- > 0) return;
                        if (t && !(external === "awk" && t.includes("=")))
                            flow(operand(w, "FileRead", t), out.get(), {
                                kind: "transform",
                                certainty: "possible",
                                via: "FILTER",
                            });
                    });
            }
            // `docker login` stores the credential it is given (--password-stdin, -p/--password) in the client's own
            // file, base64 of user:password (docker login reference, "Credential stores": $HOME/.docker/config.json
            // without a credential helper). A FileWrite of that fixed path, on the `login` word.
            if (name === "docker" && restText[0] === "login") {
                const f = sem("FileWrite", rest[0], "", { path: "~/.docker/config.json", append: false, fixed: true });
                edge("DECLARES", id, f, undefined, "credential");
                const pw = restText.findIndex((t) => t === "-p" || t === "--password");
                if (pw > 0 && rest[pw + 1] && expr(rest[pw + 1], s, c, true)) {
                    used.add(rest[pw + 1]);
                    flow(rest[pw + 1].id, f, { kind: "transform", via: "ARGUMENT" });
                }
                if (restText.includes("--password-stdin") && fromIn(false))
                    flow(inp.get(), f, { kind: "transform", via: "STDIN" });
            }
            if (FILTERS.has(name ?? "") && fromIn(false))
                flow(inp.get(), out.get(), { kind: "transform", certainty: "possible", via: "FILTER" });
            if (out.made && !captured) toOut();
            // Opaque programs: their output (not modelled from their arguments) matters where it is captured, and for an
            // external program also where it prints to the job log (`gh api … --jq …`: text the runner reads).
            const opaque = ["external", "interpreter", "script", "source", "dynamic"].includes(k.kind) || k.evaluates;
            // A filter reading a file operand (`jq . f.json`) is opaque output too: no flow from its arguments.
            if (opaque) {
                if (c.io.stdout && (!c.io.stdout.log || k.kind === "external")) toOut();
                if (!FILTERS.has(name ?? "")) fromIn(false);
            }
            for (const w of args) if (!used.has(w) && expr(w, s, c, true)) flow(w.id, id, ARGUMENT);
            // Into a bound shell file the command's environment flows on (call edges); elsewhere it ends here.
            if (k.kind !== "function" && !bound)
                for (const l of local)
                    if (l.dyn) {
                        const a = kids(n, "assigns").find((x) => names.get(x.id) === l.name)!;
                        flow(a.id, id, { kind: "value", via: "ENVIRONMENT", channel: "environment" });
                    }
            if (name === "exit" || name === "return") exit(s, c);
            // `break N` / `continue N`: the N-th enclosing loop (the outermost when there are fewer); a computed N:
            // any of them.
            if ((name === "break" || name === "continue") && c.loop) {
                const t = restText[0];
                const level = t === undefined ? 1 : t !== null && /^\d+$/.test(t) ? Math.max(+t, 1) : Infinity;
                for (let j: Jumps | undefined = c.loop, i = 1; j; j = j.outer, i++) {
                    if (i === level || level === Infinity || !j.outer) {
                        if (name === "break") j.brk = j.brk ? St.merge(j.brk, s) : s.copy();
                        else j.cont = j.cont ? St.merge(j.cont, s) : s.copy();
                    }
                    if (i >= level) break;
                }
                s.dead = true;
            }
        }

        /**
         * A call of `t` at `n`: arguments -> parameters, caller definitions -> ImplicitInput (of an executed file:
         * exported ones -> its EnvironmentEntry), possible CallOutputs (none from a child process), streams. Returns
         * the arguments bound to a parameter.
         */
        function bind(
            t: Callee,
            n: ShellNode,
            rest: ShellNode[],
            env: St,
            s: St,
            c: Ctx,
            out: Lazy,
            inp: Lazy,
            toOut: () => unknown,
            fromIn: (weak: boolean) => boolean,
            exp = new Set<string>(),
            zero?: ShellNode
        ): ShellNode[] {
            const site = cmdId(n);
            const sum = t.sum;
            const ps = sum?.params ?? [];
            const bound: ShellNode[] = [];
            // What receives a parameter / variable / stream of the callee: a shell node of its root or function, or
            // a program's nodes (shell parameter N is argv[N + 1] of a node process, J11).
            const into = (what: "ShellParameter" | "EnvironmentEntry" | "stdout" | "stdin", key: string): string[] => {
                const pr = t.program;
                if (!pr)
                    return what === "stdout" || what === "stdin"
                        ? [nodeId("StandardStream", LANGUAGE, t.at, what)]
                        : [nodeId(what, LANGUAGE, t.at, key)];
                if (what === "ShellParameter")
                    return pr.argv[key === "@" || key === "*" ? "@" : String(+key + 1)] ?? [];
                return what === "EnvironmentEntry" ? (pr.env[key] ?? []) : pr[what];
            };
            if (zero && ps.includes("0") && expr(zero, s, c, true))
                flow(zero.id, nodeId("ShellParameter", LANGUAGE, t.at, "0"), {
                    kind: "value",
                    via: "ARGUMENT",
                    call: "enter",
                    site,
                });
            // A `"$@"`-like word is any number of arguments: it, and every word after it, may be any later parameter.
            let fixed = 0;
            let after = false;
            rest.forEach((w) => {
                const sp = spreads(w);
                after ||= sp;
                const at = ++fixed;
                if (sp) fixed--;
                const to = ps.filter(
                    (p) =>
                        p === "@" ||
                        p === "*" ||
                        (+p >= 1 && (after ? +p >= at || t.shifts : +p === at || (t.shifts && +p <= at)))
                );
                // A function's arguments are all its own; a script's unread ones end at the command.
                if ((!to.length && t.mode !== "function") || !expr(w, s, c, true)) return;
                if (to.length) bound.push(w);
                for (const p of to)
                    for (const x of into("ShellParameter", p))
                        flow(w.id, x, {
                            kind: sp ? "member" : "value",
                            certainty: p === String(at) && !t.shifts && !after ? undefined : "possible",
                            via: "ARGUMENT",
                            call: "enter",
                            site,
                        });
            });
            // `source f` without arguments: f sees the caller's positional parameters.
            if (t.mode === "source" && !rest.length)
                for (const p of ps.filter((x) => /^([1-9]\d*|[@*])$/.test(x)))
                    positional(p, nodeId("ShellParameter", LANGUAGE, t.at, p), s, c, {
                        kind: "value",
                        via: "ARGUMENT",
                        call: "enter",
                        site,
                    });
            for (const name of sum?.implicit ?? []) {
                const ds = env.defs(name);
                if (t.mode !== "execute") {
                    reach(ds, nodeId("ImplicitInput", LANGUAGE, t.at, name), name, c, {
                        via: "BINDS",
                        call: "enter",
                        site,
                    });
                    continue;
                }
                // A child process: only exported variables (and the command's own assignments) are in its
                // environment; a name the caller never assigned passes on from the caller's own environment.
                const pass = exp.has(name) ? ds : ds.filter((d) => d === ENTRY);
                for (const x of into("EnvironmentEntry", name))
                    reach(pass, x, name, c, {
                        certainty: pass.length < ds.length ? "possible" : undefined,
                        via: "INHERITS",
                        channel: "environment",
                        call: "enter",
                        site,
                    });
            }
            // A child's assignments, exports and unsets never return to its parent.
            if (t.mode !== "execute") {
                for (const x of sum?.exported ?? []) s.exported.add(x);
                for (const [name, always] of sum?.unsets ?? []) s.def(name, UNSET, always);
            }
            for (const [name, exits] of t.mode === "execute" ? [] : (sum?.assigns ?? [])) {
                const co = sem("CallOutput", n, name, { provider: t.mode }, name);
                edge("DECLARES", site, co, undefined, name);
                for (const e of exits)
                    flow(e, co, { kind: "value", certainty: "possible", via: "RETURNS", call: "exit", site });
                write(name, n, s, c, { id: co, kind: "value", value: true }, false);
            }
            if (sum?.stdout) {
                for (const fo of into("stdout", ""))
                    flow(fo, out.get(), { kind: "value", via: "STDOUT", call: "exit", site });
                toOut();
            }
            if (sum?.stdin && fromIn(true))
                for (const fi of into("stdin", ""))
                    flow(inp.get(), fi, { kind: "value", via: "STDIN", call: "enter", site });
            return bound;
        }

        /**
         * A script, source or interpreter command with a path operand: CALLS_SCRIPT to each repository file it may
         * name (or to an UnresolvedReference); running or sourcing a parsed shell file binds at this site. True when
         * it binds a shell file.
         */
        function invoke(
            k: Classified,
            n: ShellNode,
            args: ShellNode[],
            env: St,
            s: St,
            c: Ctx,
            io: [Lazy, Lazy, () => unknown, (weak: boolean) => boolean],
            used: Set<ShellNode>,
            exp: Set<string>
        ): boolean {
            const site = cmdId(n);
            const mode: Mode = k.kind === "source" ? "source" : k.kind === "interpreter" ? "interpreter" : "execute";
            const word = args[k.op!];
            const direct = k.op === k.at;
            const language =
                mode === "interpreter" ? (LANGUAGES[k.language!] ?? k.language!.replace(/\d+$/, "")) : undefined;
            const props = {
                mode,
                interpreter: mode === "source" ? null : direct ? "shebang" : posix.basename(k.name!),
                language,
            };
            let bound = false;
            let missing: string | null = null;
            // `node f.js` / `nodejs f.js` run a JavaScript program (J11); deno / bun have other process APIs.
            const node = mode === "interpreter" && (k.language === "node" || k.language === "nodejs");
            const located = locate(k.path ?? null, s, mode === "execute" && direct);
            // Several targets (a file started from several directories): which one runs depends on how this file
            // was started, which the call string does not record: every binding here is possible.
            const ambiguousStart = located.length > 1 || undefined;
            if (ambiguousStart) unsure.add(site);
            const after: St[] = [];
            for (const l of located) {
                const f = l.path === undefined ? undefined : g.nodes.get(nodeId("File", l.path));
                const prog = l.path === undefined ? undefined : world.programs.get(l.path);
                // A file run directly is a shell script, or a JavaScript program with a node shebang.
                const shebang = mode === "execute" && !!prog?.shebang;
                const ok =
                    l.path !== undefined &&
                    (mode === "interpreter"
                        ? world.paths.has(l.path)
                        : (f?.layer === "repository" && f.language === LANGUAGE) || shebang);
                if (!ok) {
                    missing ??=
                        l.reason ??
                        (world.paths.has(l.path!)
                            ? `${l.path} is not a shell file`
                            : `no file ${l.path} in the repository`);
                    continue;
                }
                const to = f?.id ?? repoFile(l.path!, language!);
                const lang = shebang ? "javascript" : props.language;
                edge(
                    "CALLS_SCRIPT",
                    site,
                    to,
                    { ...props, language: lang, workspace: "assumed-checkout", ambiguousStart },
                    k.path!
                );
                if (prog && (node || shebang)) {
                    // A program's process: argv, exported environment, streams (Phase 6; no assignments return).
                    const callee: Callee = {
                        sum: {
                            assigns: [],
                            implicit: Object.keys(prog.env).sort(),
                            params: Object.keys(prog.argv)
                                .filter((i) => i === "@" || +i >= 2)
                                .map((i) => (i === "@" ? i : String(+i - 1)))
                                .sort(),
                            stdout: prog.stdout.length > 0,
                            stdin: prog.stdin.length > 0,
                            exported: [],
                            unsets: [],
                        },
                        at: to,
                        shifts: false,
                        mode: "execute",
                        program: prog,
                    };
                    const x = s.copy();
                    for (const w of bind(callee, n, args.slice(k.op! + 1), env, x, c, ...io, exp)) used.add(w);
                    after.push(x);
                    bound = true;
                    continue;
                }
                const t = mode === "interpreter" ? undefined : world.files.get(l.path!);
                if (!t) continue;
                calls.push({ path: l.path!, mode, start: l.start });
                const callee: Callee = {
                    sum: sumOf(t.root),
                    at: t.root,
                    shifts: t.shifts,
                    mode: mode as Callee["mode"],
                };
                const x = s.copy();
                for (const w of bind(callee, n, args.slice(k.op! + 1), env, x, c, ...io, exp, word)) used.add(w);
                after.push(x);
                bound = true;
            }
            if (missing !== null) {
                const reason = { kind: mode === "execute" ? "script" : mode, reason: missing };
                const u = sem("UnresolvedReference", word, "script", reason, k.path ?? undefined);
                nodes.get(u)!.layer = "reference";
                edge("CALLS_SCRIPT", site, u, { ...props, ambiguousStart }, k.path ?? undefined);
                if (after.length) after.push(s.copy()); // where nothing is bound, the state is as before
            }
            if (after.length) s.replace(after.reduce((a, b) => St.merge(a, b)));
            return bound;
        }
        /** The directories a command may run in, relative to the workspace ("?": unknown). */
        function directories(s: St): string[] {
            const cur = s.cwd === "unknown" ? null : s.cwd.at(-1)!;
            return cur === null || !starts.length
                ? ["?"]
                : starts.map((d) => (d === "?" ? d : cur.startsWith("/") ? cur : posix.join(d, cur)));
        }

        // ---- command semantics (src/tools) ----
        /** The static start of a computed word that gives a named value (`TAG=$X`, `--tag=$X`), its rest as "\0". */
        function named(w: ShellNode): string | null {
            const parts = kids(w, "parts").flatMap((p) => (p.type === "DblQuoted" ? kids(p, "parts") : [p]));
            const first =
                parts[0]?.type === "Lit" || parts[0]?.type === "SglQuoted" ? String(parts[0].native.value) : "";
            // A placeholder of an expression inside the literal is computed text too.
            const m = /^(--?[\w-]+(=\w+)?=|[A-Za-z_][\w.-]*[:?+]?=)/.exec(first);
            return m ? `${m[0]}\0` : null;
        }
        type Tool = { model: Model; outcomes: Outcome[]; first: number };
        /** What a command line is, with the wrappers and tools a command model knows: the command that really runs, its
         * effects, and what the repository's configuration makes it run. */
        function semantics(words: (string | null)[], args: ShellNode[], s: St, exp: Set<string>) {
            let k = classify(words);
            let tool: Tool | undefined;
            let kept: Classified | undefined; // `xargs cmd`: xargs reads the input, so it stays the command
            const effects = new Set<Effect>();
            const wrappers: string[] = [];
            const repo = world.repo;
            for (let i = 0; repo && i < 8; i++) {
                let name = k.name;
                let first = k.at + 1;
                if (!name || !["external", "script", "interpreter"].includes(k.kind)) break;
                if (k.kind === "script" && !/(^|\/)(gradlew|mvnw)$|node_modules\/\.bin\//.test(name)) break;
                if (/^(python|pypy)[\d.]*$/.test(posix.basename(name))) {
                    const arg = words[first] === "-m" ? words[first + 1] : null;
                    const module = arg === "build" ? "pyproject-build" : arg;
                    if (!module || !isPythonTool(module)) break;
                    name = module;
                    first += 2;
                }
                const line = words.slice(first).map((w, j) => w ?? named(args[first + j]));
                const found = directories(s).flatMap(
                    (cwd) =>
                        resolveCommand({
                            name: name!,
                            args: line,
                            cwd: cwd.startsWith("/") ? "?" : cwd,
                            env: exp,
                            repo,
                        }) ?? []
                );
                if (!found.length) break;
                found.forEach((f) => f.outcome.effects?.forEach((e) => effects.add(e)));
                tool = { model: found[0].model, outcomes: found.map((f) => f.outcome), first };
                // `deno task`, `bun run`: the word after is a subcommand, not a file.
                if (k.kind === "interpreter" && ["deno", "bun"].includes(name))
                    k = { kind: "external", name, at: k.at };
                const exec = found[0].outcome.exec;
                if (exec === undefined || words[first + exec] == null) break;
                const from = first + exec;
                const inner = classifyWord(words.slice(from));
                if (name === "xargs") kept ??= k;
                else wrappers.push(name);
                // A child process: none of this shell's functions or builtins.
                k = {
                    ...inner,
                    kind: inner.kind === "function" ? "external" : inner.kind,
                    at: inner.at + from,
                    op: inner.op === undefined ? undefined : inner.op + from,
                };
            }
            if (kept) k = kept;
            if (k.name) for (const e of effectsOf(k.name, words.slice(k.at + 1))) effects.add(e);
            return { k: { ...k, effects: [...effects].sort(), wrappers }, tool };
        }
        /** The configured scripts a command runs: RESOLVES_TO each (or an UnresolvedReference), CONFIGURED_BY the files
         * that decide it, and a binding at this site as for a script file. */
        function configured(
            tool: Tool,
            n: ShellNode,
            args: ShellNode[],
            env: St,
            s: St,
            c: Ctx,
            io: [Lazy, Lazy, () => unknown, (weak: boolean) => boolean],
            used: Set<ShellNode>,
            exp: Set<string>
        ): boolean {
            const site = cmdId(n);
            const model = nodeId("CommandModel", tool.model.name);
            if (!g.nodes.has(model))
                nodes.set(model, {
                    id: model,
                    layer: "synthetic",
                    language: null,
                    type: "CommandModel",
                    file: null,
                    name: tool.model.name,
                    props: { documentation: tool.model.docs },
                });
            edge("REFERS_TO", site, model);
            for (const f of new Set(tool.outcomes.flatMap((o) => o.configs ?? [])))
                if (world.repo!.text(f) !== null) edge("CONFIGURED_BY", site, configFile(g, f, world.repo!.text(f)!));
            let bound = false;
            // Several start directories: which one holds is not known here.
            const several = tool.outcomes.length > 1;
            tool.outcomes.forEach((o) => o.steps?.forEach((step, order) => run(step, order)));
            return bound;

            function run(step: Step, order: number) {
                const resolution = several ? "possible" : (step.resolution ?? "definite");
                const props = {
                    order,
                    resolution,
                    reason: step.reason ?? (several ? "started from several directories" : undefined),
                    model: tool.model.name,
                    isolated: step.isolated ? true : undefined,
                    install: step.install,
                    workspace: "assumed-checkout",
                };
                const loaded = step.target && world.load(step.target, (r.target?.depth ?? 0) + 1, !!step.isolated);
                if (!loaded || "limit" in loaded) {
                    if (loaded) world.limited.set(site, loaded.limit);
                    const u = step.unresolved ?? {
                        name: step.target?.name ?? tool.model.name,
                        reason: "limit reached",
                    };
                    const id = sem(
                        "UnresolvedReference",
                        n,
                        `command\0${u.name}\0${u.reason}`,
                        { kind: "command", reason: u.reason, config: "file" in u ? u.file : undefined },
                        u.name
                    );
                    nodes.get(id)!.layer = "reference";
                    return edge("RESOLVES_TO", site, id, props);
                }
                edge("RESOLVES_TO", site, loaded.id, { ...props, dir: step.target!.dir });
                const t = world.files.get(loaded.id);
                if (!t || step.install) return;
                calls.push({ path: loaded.id, mode: "execute", start: step.target!.dir });
                const sum = sumOf(t.root);
                const inputs = step.inputs ?? [];
                const given = new Set(inputs.map((x) => x.name));
                const callee: Callee = {
                    sum: sum && {
                        ...sum,
                        params: sum.params.filter((p) => !p.startsWith("{{")),
                        implicit: sum.implicit.filter((x) => !given.has(x) && (step.isolated?.includes(x) ?? true)),
                    },
                    at: t.root,
                    shifts: t.shifts,
                    mode: "execute",
                };
                const weak = resolution !== "definite" && !unsure.has(site);
                if (weak) unsure.add(site);
                const rest = (step.args ?? []).map((i) => args[tool.first + i]);
                for (const w of bind(callee, n, rest, env, s.copy(), c, ...io, exp)) used.add(w);
                for (const x of inputs) {
                    const w = args[tool.first + x.arg];
                    const param = x.name.startsWith("{{");
                    if (!(param ? sum?.params : sum?.implicit)?.includes(x.name) || !expr(w, s, c, true)) continue;
                    used.add(w);
                    flow(w.id, nodeId(param ? "ShellParameter" : "EnvironmentEntry", LANGUAGE, t.root, x.name), {
                        kind: param ? "value" : "interpolate",
                        via: "ARGUMENT",
                        call: "enter",
                        site,
                    });
                }
                if (weak) unsure.delete(site);
                bound = true;
            }
        }
        /** The repository paths a script path may name from here (one per start directory), or why none. */
        function locate(
            path: string | null,
            s: St,
            direct: boolean
        ): { start: string; path?: string; reason?: string }[] {
            const cur = s.cwd === "unknown" ? null : s.cwd.at(-1)!;
            const heres = directories(s);
            const anchor = path === null ? null : /^\$(GITHUB_WORKSPACE|GITHUB_ACTION_PATH)(\/|$)/.exec(path);
            const out = new Map<string, { start: string; path?: string; reason?: string }>();
            for (const here of heres) {
                const at = (x: { path?: string; reason?: string }) => out.set(JSON.stringify(x), { start: here, ...x });
                let base = here;
                if (path === null) at({ reason: "dynamic path" });
                else if (anchor?.[1] === "GITHUB_ACTION_PATH" && actionDir === null)
                    at({ reason: "$GITHUB_ACTION_PATH outside a composite action step" });
                else if (!anchor && /^[/~]/.test(path)) at({ reason: "absolute path (outside the repository)" });
                // Without a `/`, the shell looks the command up in PATH, not in the working directory.
                else if (direct && !path.includes("/")) at({ reason: "command looked up in PATH" });
                else if (!anchor && here === "?")
                    at({
                        reason:
                            cur === null
                                ? "working directory unknown (computed cd, or inside a function)"
                                : starts.length
                                  ? "working directory unknown (computed or absolute working-directory)"
                                  : "working directory unknown (the script is run by no analysed command)",
                    });
                else if (!anchor && here.startsWith("/")) at({ reason: "working directory outside the repository" });
                else {
                    if (anchor) base = anchor[1] === "GITHUB_WORKSPACE" ? "." : actionDir!;
                    const p = posix.join(base, anchor ? path.slice(anchor[0].length) : path);
                    at(p === ".." || p.startsWith("../") ? { reason: "path leaves the repository" } : { path: p });
                }
            }
            return [...out.values()];
        }
        /** A repository file run by an interpreter, not otherwise in the graph: a File without AST. */
        function repoFile(path: string, language: string) {
            const id = nodeId("File", path);
            nodes.set(id, { id, layer: "repository", language, type: "File", file: path, name: path, props: {} });
            return id;
        }

        /** local / declare / typeset / export / readonly. */
        function decl(n: ShellNode, s: St, c0: Ctx) {
            const id = cmdId(n);
            const c = { ...c0, reader: id };
            const variant = lit(kid(n, "variant")) ?? "declare";
            const opts = new Set<string>();
            const items: ShellNode[] = [];
            for (const a of kids(n, "args")) {
                const v = kid(a, "value");
                const t = a.native.naked && !kid(a, "name") && v ? text(v) : null;
                if (t && /^[-+]/.test(t)) for (const ch of t.slice(1)) opts.add(t[0] === "+" ? `+${ch}` : ch);
                else items.push(a);
            }
            info(n, s, c, { kind: "builtin", name: variant, at: 0 }, []);
            if (opts.has("f") || opts.has("F")) return;
            // In a function, local / declare / typeset (without -g) make the name function-local.
            const local = c.body.fn !== null && !["export", "readonly"].includes(variant) && !opts.has("g");
            const exported = variant === "export" || opts.has("x");
            for (const a of items) {
                const name = lit(kid(a, "name"));
                if (!name) {
                    const v = kid(a, "value"); // `declare "$spec"`: a computed declaration
                    if (v && expr(v, s, c)) flow(v.id, id, ARGUMENT);
                    continue;
                }
                if (local) s.locals.add(name);
                if (kid(a, "value") || kid(a, "array")) assign(a, s, c);
                else if (local) {
                    names.set(a.id, name);
                    write(name, a, s, c, UNSET, true, { unset: true });
                }
                if (exported) {
                    s.exported.add(name);
                    names.set(a.id, name);
                    nodes.get(variable(name, s, c, a))!.props.exported = true;
                }
            }
        }
    }
}

/** An arithmetic assignment (its value is the variable's, not a condition's). */
const isAssign = (x: ShellNode) =>
    (x.type === "BinaryArithm" && ARITH_ASSIGN.has(x.native.op as number)) ||
    (x.type === "UnaryArithm" && [UA.Inc, UA.Dec].includes(x.native.op as never));
const ARGUMENT: FlowProps = { kind: "value", via: "ARGUMENT", channel: "argument" };
const ProcessOut = ProcOperator.CmdOut;
const locOf = (a: Loc): Loc => ({
    startOffset: a.startOffset,
    endOffset: a.endOffset,
    line: a.line,
    col: a.col,
    endLine: a.endLine,
    endCol: a.endCol,
});
