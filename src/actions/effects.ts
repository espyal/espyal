// The effect model (Phase 7, Stage 5): a language-independent description of what one operation does, so the traversal
// can tell an operation that may write a runner file (GITHUB_OUTPUT …) from one that cannot. Frontends classify their
// operations into it: Bash commands (shellEffect) and JavaScript operations (jsEffect).
// The default is `unknown`: an operation is known only through a model that cites its specification and records the
// form it applies to and what it assumes. A name alone never makes an operation known (an executable found through
// PATH can be anything); external utilities are not modelled this phase.
// Language independent like the registry: no frontend, graph or parser module is imported here.
import { builtinModules } from "node:module";

/** A resource an operation reads or writes. `name`: a path, a runner file (GITHUB_OUTPUT, GITHUB_ENV, GITHUB_PATH,
 * GITHUB_STEP_SUMMARY, GITHUB_STATE), an artifact or cache name; null when computed (it may be any of its kind). */
export type ResourceRef = {
    kind: "file" | "runner-file" | "artifact" | "cache" | "stream";
    name: string | null;
    record?: string; // a runner file record's name (an output, a variable)
};
/** An effect outside the model. `local`: on this machine (files, processes: it may write any runner file); `service`:
 * a request to a remote service, made by code a summary describes (its local effects are the summary's). */
export type UnknownEffect = { what: string; scope: "local" | "service" };
export type EffectModel = {
    operation: string; // what was classified, e.g. "bash builtin echo", "node:fs.appendFileSync"
    form: string; // the invocation form the model applies to
    applies: string; // dialect / version applicability
    reads: ResourceRef[];
    writes: ResourceRef[]; // beyond the redirections / file operations the frontend parses for the same operation
    transforms: string[]; // known value transformations
    process: string[]; // process-local state: variables, options, working directory, file descriptors
    runner: string[]; // runner state
    unknown: UnknownEffect[];
    assumptions: string[];
    rules: string[]; // citations
};

const model = (m: Partial<EffectModel> & Pick<EffectModel, "operation" | "form" | "applies">): EffectModel => ({
    reads: [],
    writes: [],
    transforms: [],
    process: [],
    runner: [],
    unknown: [],
    assumptions: [],
    rules: [],
    ...m,
});

/** Whether the operation may write runner file `file`: an unknown local effect, or a declared write to it or to a file
 * or runner file whose name is computed. */
export function mayWrite(e: EffectModel, file: string): boolean {
    return (
        e.unknown.some((u) => u.scope === "local") ||
        e.writes.some((w) => (w.kind === "runner-file" || w.kind === "file") && (w.name === null || w.name === file))
    );
}

// ---- Bash ----
// Builtins by dialect. bash: GNU Bash 5.2 (the version of the runner images; `enable` of bash 5.2.21 lists exactly these
// plus bind/declare/let/local/readonly/typeset…), Bash Reference Manual (BRM) 4.1 Bourne Shell Builtins, 4.2 Bash
// Builtin Commands, 4.3.1/4.3.2 set/shopt, 6.8.1 Directory Stack, 7.2 Job Control, 8.7 Programmable Completion, 9.2
// History; `true` / `false`: bash 5.2 `help true`, `help false`. posix: dash 0.5.12, dash(1) "Builtins" (the shell
// `sh` runs on Ubuntu runner images), plus the flow-control builtins break, continue, return and `local`.
// BRM 3.7.2: a name is looked up as a function first, then as a builtin, then through PATH; a function of the same
// name (the Bash frontend binds the call to it) shadows the builtin, which is why callers pass `shadowed`.
const BRM = (section: string) => `GNU Bash Reference Manual ${section} (bash 5.2)`;
const DASH = "dash(1) Builtins (dash 0.5.12)";
type Builtin = { what: Partial<EffectModel>; rules: string[]; posix?: true };
const quiet = (rules: string[], posix?: true): Builtin => ({ what: {}, rules, posix });
const proc = (what: string, rules: string[], posix?: true): Builtin => ({ what: { process: [what] }, rules, posix });
const stdout = (what: string, rules: string[], posix?: true): Builtin => ({
    what: { writes: [{ kind: "stream", name: "stdout" }], transforms: [what] },
    rules,
    posix,
});
const unknownLocal = (what: string, rules: string[], posix?: true): Builtin => ({
    what: { unknown: [{ what, scope: "local" }] },
    rules,
    posix,
});
const BUILTINS: Record<string, Builtin> = {
    ":": quiet([BRM("4.1 `:`"), DASH], true),
    true: quiet(["bash 5.2 `help true`", DASH], true),
    false: quiet(["bash 5.2 `help false`", DASH], true),
    test: quiet([BRM("4.1 test, 6.4"), DASH], true),
    "[": quiet([BRM("4.1 test, 6.4"), DASH], true),
    echo: stdout("its arguments, separated by spaces, to standard output", [BRM("4.2 echo"), DASH], true),
    printf: {
        what: {
            writes: [{ kind: "stream", name: "stdout" }],
            transforms: ["its arguments formatted by the format string, to standard output"],
            process: ["-v VAR assigns the output to a shell variable instead"],
        },
        rules: [BRM("4.2 printf"), DASH],
        posix: true,
    },
    pwd: stdout("the working directory, to standard output", [BRM("4.1 pwd"), DASH], true),
    cd: proc("the working directory (reads CDPATH, sets PWD / OLDPWD)", [BRM("4.1 cd"), DASH], true),
    pushd: proc("the working directory and the directory stack", [BRM("6.8.1 pushd")]),
    popd: proc("the working directory and the directory stack", [BRM("6.8.1 popd")]),
    dirs: stdout("the directory stack, to standard output", [BRM("6.8.1 dirs")]),
    read: proc("shell variables, from standard input (or -u fd)", [BRM("4.2 read"), DASH], true),
    mapfile: proc("an array variable, from standard input (or -u fd)", [BRM("4.2 mapfile")]),
    readarray: proc("an array variable, from standard input (or -u fd)", [BRM("4.2 readarray")]),
    unset: proc("shell variables and functions", [BRM("4.1 unset"), DASH], true),
    set: proc("shell options and positional parameters", [BRM("4.3.1 set"), DASH], true),
    shift: proc("positional parameters", [BRM("4.1 shift"), DASH], true),
    shopt: proc("shell options", [BRM("4.3.2 shopt")]),
    getopts: proc("shell variables (OPTIND, OPTARG, the name given)", [BRM("4.1 getopts"), DASH], true),
    return: proc("control flow", [BRM("4.1 return")], true),
    exit: proc("control flow (the shell exits)", [BRM("4.1 exit"), DASH], true),
    break: proc("control flow", [BRM("4.1 break")], true),
    continue: proc("control flow", [BRM("4.1 continue")], true),
    wait: proc("waits for the shell's own child processes", [BRM("7.2 wait"), DASH], true),
    jobs: stdout("the shell's jobs, to standard output", [BRM("7.2 jobs"), DASH], true),
    fg: proc("job control of the shell's own jobs", [BRM("7.2 fg"), DASH], true),
    bg: proc("job control of the shell's own jobs", [BRM("7.2 bg"), DASH], true),
    disown: proc("the shell's job table", [BRM("7.2 disown")]),
    type: stdout("how names would be interpreted, to standard output", [BRM("4.2 type"), DASH], true),
    hash: proc("the shell's table of command locations", [BRM("4.1 hash"), DASH], true),
    ulimit: proc("resource limits of the shell and its children", [BRM("4.2 ulimit"), DASH], true),
    umask: proc("the file-creation mask", [BRM("4.1 umask"), DASH], true),
    help: stdout("builtin documentation, to standard output", [BRM("4.2 help")]),
    logout: proc("control flow (exits a login shell)", [BRM("4.2 logout")]),
    caller: stdout("the active subroutine call, to standard output", [BRM("4.2 caller")]),
    compgen: stdout("completion matches, to standard output", [BRM("8.7 compgen")]),
    complete: proc("completion specifications", [BRM("8.7 complete")]),
    times: stdout("process times, to standard output", [BRM("4.1 times"), DASH], true),
    unalias: proc("alias definitions", [BRM("4.2 unalias"), DASH], true),
    export: proc("exported shell variables", [BRM("4.1 export"), DASH], true),
    readonly: proc("read-only shell variables", [BRM("4.1 readonly"), DASH], true),
    local: proc("function-local shell variables", [BRM("4.2 local"), "dash(1) local"], true),
    declare: proc("shell variables and their attributes", [BRM("4.2 declare")]),
    typeset: proc("shell variables and their attributes", [BRM("4.2 typeset")]),
    let: proc("shell variables (arithmetic evaluation)", [BRM("4.2 let")]),
    // Reached only as `command -v|-V name` (with a command word the frontend classifies the command it runs).
    command: stdout("how a name would be interpreted, to standard output (-v / -V)", [BRM("4.2 command"), DASH], true),
    // Builtins whose effects reach beyond the process in ways the Bash frontend does not follow.
    kill: unknownLocal(
        "signals any process by id (what the receiving process then does)",
        [BRM("7.2 kill"), DASH],
        true
    ),
    enable: unknownLocal(
        "loads builtins from shared objects (-f) or disables builtins (-n), so later names resolve through PATH",
        [BRM("4.2 enable")]
    ),
    history: unknownLocal("reads and writes a history file named by its operand (-a, -n, -r, -w)", [
        BRM("9.2 history"),
    ]),
    exec: unknownLocal(
        "without a command, its redirections apply to the shell itself, so later commands' output goes there (not followed)",
        [BRM("4.1 exec"), DASH],
        true
    ),
    eval: unknownLocal("evaluates its arguments as shell code", [BRM("4.1 eval"), DASH], true),
    trap: unknownLocal("evaluates its argument as shell code when a signal arrives", [BRM("4.1 trap"), DASH], true),
    alias: unknownLocal("defines text substituted for command names", [BRM("4.2 alias"), DASH], true),
};

/** A parsed shell command, as the Bash frontend classified it (ShellCommand props). `program`: for a command that runs
 * code (function, sourced or run script, interpreter): whether Espyal analyses that code (its own operations are then
 * classified one by one), with the reason when not. */
export type ShellOperation = {
    name: string | null;
    kind: "assignment" | "builtin" | "function" | "source" | "script" | "interpreter" | "external" | "dynamic";
    dialect: "bash" | "posix";
    evaluates?: boolean;
    program?: { analysed: true } | { analysed: false; reason: string };
    viaBuiltin?: boolean; // run through the `builtin` command (`builtin echo …`)
    // Why the shell's environment may define code before the script runs (B4): a startup file (BASH_ENV; ENV), or
    // exported functions (BASH_FUNC_<name>%%) that replace a builtin of that name; null / absent: none is set.
    environment?: string | null;
};
/** Whether an environment variable named `name` (null: a name that is not static) may define code for a shell of
 * `dialect`: bash sources $BASH_ENV at startup when not interactive (BRM 6.2) and imports BASH_FUNC_<name>%% variables
 * as functions (BRM 3.3, `export -f`); ENV names the startup file of sh (dash(1): interactive shells only; counted for
 * sh, never for bash, which reads it only in POSIX mode). Under sh, BASH_* count too: sh may be bash in POSIX mode. */
export function definesShellCode(name: string | null, dialect: "bash" | "posix"): boolean {
    return name === null || name === "BASH_ENV" || /^BASH_FUNC_./.test(name) || (name === "ENV" && dialect === "posix");
}

const PATH = ["the program is whatever PATH resolves the name to on the runner"];
/** The effect of one shell command; its redirections are the frontend's file operations, classified separately. */
export function shellEffect(c: ShellOperation): EffectModel {
    const op = `${c.dialect} ${c.kind} ${c.name ?? "(computed name)"}`;
    const unknown = (what: string, assumptions: string[] = [], rules: string[] = []) =>
        model({
            operation: op,
            form: "a parsed simple command",
            applies: c.dialect,
            unknown: [{ what, scope: "local" }],
            assumptions,
            rules,
        });
    // `builtin` is a bash builtin (BRM 4.2) but not one of dash's: under sh it is a program found through PATH.
    if (c.viaBuiltin && c.dialect === "posix")
        return unknown("builtin: not a builtin of dash; found through PATH (it runs whatever that program does)", PATH);
    switch (c.kind) {
        case "assignment":
            return model({
                operation: op,
                form: "assignments without a command word",
                applies: c.dialect,
                process: ["shell variables"],
                rules: [BRM("3.4 Shell Parameters")],
            });
        case "dynamic":
            return unknown("a command whose name is computed at run time");
        case "function":
        case "source":
        case "script":
        case "interpreter":
            if (c.evaluates) return unknown(`${c.name ?? "the command"} evaluates code from text or standard input`);
            if (c.program?.analysed)
                return model({
                    operation: op,
                    form: "runs code Espyal analyses",
                    applies: c.dialect,
                    process: ["the code it runs: its operations are classified one by one"],
                    rules: [BRM("3.7.2")],
                });
            return unknown(`${c.name ?? "the command"}: ${c.program?.reason ?? "the code it runs is not analysed"}`);
    }
    // A builtin: the dialect's own (the frontend binds a call of a function of the same name as `function`, so
    // `builtin` / `external` here means no function or sourced function shadows it, BRM 3.7.2; a name the frontend
    // calls external that is a builtin of the dialect, e.g. `export`, `command -v`, is the builtin, found before PATH).
    const b = c.name !== null && Object.hasOwn(BUILTINS, c.name) ? BUILTINS[c.name] : undefined;
    if (!b || (c.dialect === "posix" && !b.posix))
        return unknown(
            c.kind === "external"
                ? `${c.name}: an external program found through PATH; no model of its effects`
                : `${c.name}: not a builtin of ${c.dialect === "posix" ? "dash" : "bash"}; found through PATH`,
            PATH
        );
    if (c.environment)
        return unknown(
            `${c.name}: the environment may define shell code that runs first or replaces it (${c.environment})`
        );
    return model({
        operation: op,
        form: "a parsed simple command naming the builtin, with no function or alias of the same name in effect",
        applies: c.dialect === "posix" ? "sh as dash 0.5 (Ubuntu runner images)" : "bash 5.x",
        assumptions: [
            c.dialect === "posix"
                ? "the step's or file's sh is dash (or bash in POSIX mode), whose builtins these are"
                : "bash is GNU Bash 5.x",
            "builtins are not disabled (no `enable -n`; an `enable` in the step is itself an unknown effect)",
            "no BASH_ENV/ENV/exported functions in the environment (the step's env and earlier GITHUB_ENV records set none)",
        ],
        rules: b.rules,
        ...b.what,
    });
}

// ---- JavaScript ----
/** The packages whose APIs Phase 6 models (src/javascript/node-models.ts): their own top-level code is not followed. */
const MODELLED_PACKAGES = new Set(["@actions/core", "@actions/exec", "@actions/github"]);
/** A JavaScript operation node of the Phase 6 frontend: an unknown call, a child process, a file write or read. */
export type JsOperation = { type: string; props: Record<string, unknown> };

export function jsEffect(n: JsOperation): EffectModel {
    const p = n.props;
    const op = `javascript ${n.type} ${String(p.api ?? p.callee ?? "")}`.trim();
    const base = {
        operation: op,
        form: "a call the JavaScript frontend resolved",
        applies: "Node.js 24 (Phase 6 models)",
    };
    switch (n.type) {
        case "OpaqueCall":
            // The github-script API client's requests (GS4): a service request made by the action's bundled client.
            return model({
                ...base,
                unknown: [
                    String(p.reason).includes("(GS4)")
                        ? { what: `${String(p.callee)}: a GitHub API request`, scope: "service" }
                        : { what: `${String(p.callee)}: ${String(p.reason)}`, scope: "local" },
                ],
                rules: String(p.reason).includes("(GS4)") ? ["GS4"] : [],
            });
        case "ChildProcess":
            return model({
                ...base,
                unknown: [{ what: `child process of ${String(p.api)} (its command is not parsed)`, scope: "local" }],
            });
        case "FileWrite":
            return model({
                ...base,
                writes: [
                    {
                        kind: p.base === "runner-file" ? "runner-file" : "file",
                        name: p.base === "unknown" ? null : String(p.path ?? ""),
                    },
                ],
            });
        case "FileRead":
            return model({
                ...base,
                reads: [{ kind: "file", name: p.base === "unknown" ? null : String(p.path ?? "") }],
            });
        case "Import": {
            // A module's top level runs when it is loaded (GS3; Node.js modules): code Espyal does not analyse may do
            // anything. A builtin module or a package Phase 6 models runs no such code; a load that fails (GS11) none.
            const spec = p.specifier === null || p.specifier === undefined ? null : String(p.specifier);
            const known =
                p.resolution === "external" &&
                spec !== null &&
                (spec.startsWith("node:") || builtinModules.includes(spec) || MODELLED_PACKAGES.has(spec));
            if (known || String(p.reason ?? "").includes("(GS11)"))
                return model({
                    ...base,
                    form: "a module load the JavaScript frontend resolved",
                    process: [`loads ${spec}`],
                });
            return model({
                ...base,
                form: "a module load",
                unknown: [
                    {
                        what: `loads ${spec ?? "a module named at run time"}: ${p.resolution === "external" ? "a package Espyal does not analyse" : String(p.reason ?? "not resolved")}; its top level runs on load`,
                        scope: "local",
                    },
                ],
                rules: ["GS3"],
            });
        }
    }
    // Every other call the frontend binds is a Phase 6 model (a value transformation, process state or a runner
    // operation the runner adapter turns into records).
    return model({ ...base, transforms: [`${n.type}: modelled by Phase 6`] });
}
