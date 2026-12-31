// Task runners with a file of their own: just, Task (Taskfile.yml), mise.
import { posix } from "node:path";
import { at, code, str, strings, type Cfg } from "./config.js";
import {
    cat,
    join,
    made,
    quote,
    replace,
    separate,
    slice,
    trim,
    UNKNOWN_VALUE,
    verbatim,
    withArgs,
    type Src,
} from "./source.js";
import {
    inDir,
    missing,
    options,
    range,
    syntaxError,
    unresolved,
    type Call,
    type Input,
    type Model,
    type Outcome,
    type Repo,
    type Step,
    type Target,
} from "./types.js";

const RUNS: Outcome["effects"] = ["runs-configuration"];

// ---- just ----
type Param = { name: string; variadic: boolean; exported: boolean; optional: boolean };
type Recipe = {
    name: string;
    start: number;
    end: number;
    params: Param[];
    deps: Src[];
    after: Src[];
    body: Src[];
    attrs: string;
    file: string;
};
type Justfile = {
    recipes: Map<string, Recipe>;
    aliases: Map<string, string>;
    vars: Map<string, string | null>;
    shell: string | null;
    exportAll: boolean;
    first: string | null;
    problems: string[];
};

function justfile(repo: Repo, file: string, into?: Justfile, seen = new Set<string>()): Justfile {
    const j: Justfile = into ?? {
        recipes: new Map(),
        aliases: new Map(),
        vars: new Map(),
        shell: null,
        exportAll: false,
        first: null,
        problems: [],
    };
    if (seen.has(file)) return j;
    seen.add(file);
    const text = repo.text(file)!;
    let recipe: Recipe | null = null;
    let attrs = "";
    let start = 0;
    for (const line of text.split("\n")) {
        const from = start;
        start += line.length + 1;
        const end = from + line.trimEnd().length;
        if (/^\s/.test(line) || !line.trim()) {
            if (recipe && line.trim()) {
                recipe.body.push(verbatim(text, from, end));
                recipe.end = end;
            }
            continue;
        }
        recipe = null;
        if (line.startsWith("#")) continue;
        if (/^\[.*\]\s*$/.test(line)) {
            attrs += line;
            continue;
        }
        const alias = /^alias\s+([\w-]+)\s*:=\s*([\w-]+)/.exec(line);
        const imp = /^(import\??|mod\??)\s+(?:[\w-]+\s+)?['"]([^'"]+)['"]/.exec(line);
        const set = /^set\s+([\w-]+)(?:\s*:=\s*(.*))?$/.exec(line);
        const v = /^(?:export\s+)?([A-Za-z_][\w-]*)\s*:=\s*(.*)$/.exec(line);
        if (alias) j.aliases.set(alias[1], alias[2]);
        else if (imp) {
            const p = posix.join(posix.dirname(file), imp[2]);
            if (imp[1].startsWith("import") && repo.has(p)) justfile(repo, p, j, seen);
            else j.problems.push(`${imp[1]} ${imp[2]} is not read`);
        } else if (set) {
            if (set[1] === "shell") j.shell = /['"]([^'"]+)['"]/.exec(set[2] ?? "")?.[1] ?? null;
            if (set[1] === "export") j.exportAll = set[2] !== "false";
        } else if (v)
            j.vars.set(
                v[1],
                /^(?:'([^']*)'|"([^"\\]*)")\s*(?:#.*)?$/
                    .exec(v[2])
                    ?.slice(1)
                    .find((x) => x !== undefined) ?? null
            );
        else {
            // `name param='default' +rest: dep (dep "arg") && after`
            const h =
                /^@?([A-Za-z_][\w-]*)((?:\s+[+*$]*[A-Za-z_][\w-]*(?:=(?:'[^']*'|"[^"]*"|\([^)]*\)|[^\s:]+))?)*)\s*:(?!=)(.*)$/.exec(
                    line
                );
            if (h) {
                const params = [
                    ...h[2].matchAll(/([+*$]*)([A-Za-z_][\w-]*)(=(?:'[^']*'|"[^"]*"|\([^)]*\)|[^\s:]+))?/g),
                ].map((m) => ({
                    name: m[2],
                    variadic: /[+*]/.test(m[1]),
                    exported: m[1].includes("$"),
                    optional: !!m[3] || m[1].includes("*"),
                }));
                const at = from + line.length - h[3].length;
                const tail = h[3].replace(/\s#.*$/, "");
                const amp = tail.indexOf("&&");
                const deps = (a: number, b: number) =>
                    [...tail.slice(a, b).matchAll(/\([^)]*\)|[\w:-]+/g)].map((m) => {
                        const inner = m[0].startsWith("(") ? 1 : 0;
                        return verbatim(text, at + a + m.index + inner, at + a + m.index + m[0].length - inner);
                    });
                const s = from + (line.startsWith("@") ? 1 : 0);
                recipe = {
                    name: h[1],
                    start: s,
                    end,
                    params,
                    deps: deps(0, amp < 0 ? tail.length : amp),
                    after: amp < 0 ? [] : deps(amp + 2, tail.length),
                    body: [],
                    attrs,
                    file,
                };
                j.recipes.set(h[1], recipe);
                j.first ??= h[1];
            }
        }
        attrs = "";
    }
    return j;
}
function just(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-f --justfile -d --working-directory --set --shell --shell-arg --color --dotenv-path --dotenv-filename --chooser",
        true
    );
    if (
        o.has(
            "-l",
            "--list",
            "--summary",
            "--show",
            "-s",
            "--dump",
            "--fmt",
            "--evaluate",
            "--variables",
            "-n",
            "--dry-run",
            "--version",
            "-V",
            "--help",
            "-h",
            "--init",
            "-e",
            "--edit",
            "--completions"
        )
    )
        return null;
    const f = o.value("-f", "--justfile");
    const file =
        f === null ? null : f ? inDir(c.cwd, f) : c.repo.up(c.cwd, ["justfile", "Justfile", ".justfile", "JUSTFILE"]);
    if (!file || !c.repo.has(file)) return { steps: [missing(file ?? inDir(c.cwd, "justfile"))], effects: RUNS };
    const j = justfile(c.repo, file);
    const wd = o.value("-d", "--working-directory");
    const root = wd ? inDir(c.cwd, wd) : wd === null ? "?" : posix.dirname(file);
    const words = o.pos.length ? range(o.pos[0], c.args.length) : [];
    const steps: Step[] = [];
    const rel = (from: string) => (from === "?" ? file : posix.relative(from, file) || file);

    const target = (r: Recipe, given: number): Target => {
        const noCd = /\bno-cd\b/.test(r.attrs);
        const dir = noCd ? c.cwd : root;
        const names = new Map(r.params.map((p) => [p.name, p]));
        const expand = (s: Src): Src =>
            replace(s, /\{\{\{\{|\{\{((?:[^}]|\}(?!\}))*)\}\}/g, (m) => {
                if (m[0] === "{{{{") return "{{";
                const e = m[1].trim();
                if (names.has(e)) return { name: `{{${e}}}`, from: "param" };
                const env = /^env(?:_var(?:_or_default)?)?\(\s*['"](\w+)['"]/.exec(e);
                if (env) return { name: env[1], from: "env" };
                const v =
                    j.vars.get(e) ??
                    /^(?:'([^']*)'|"([^"\\]*)")$/
                        .exec(e)
                        ?.slice(1)
                        .find((x) => x !== undefined);
                return v ?? UNKNOWN_VALUE;
            });
        const shebang = /^\s*#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(\S+)/.exec(r.body[0]?.text ?? "");
        const bang = shebang && posix.basename(shebang[1]);
        const shell = bang ?? posix.basename(j.shell ?? "sh");
        const ok = ["sh", "bash", "dash", "ash"].includes(shell) && !/\bscript\(/.test(r.attrs);
        const sub = (d: Src) => cat(made(`just -f ${quote(rel(dir))} `), d);
        const cont = r.body.map(trim);
        // A trailing backslash joins lines; every other line is a shell of its own.
        const cmds: Src[] = [];
        let open = false;
        for (const l of bang ? [] : cont) {
            const p = open ? null : /^[@-]+\s*/.exec(l.text);
            const x = p ? slice(l, p[0].length) : l;
            if (open) cmds.push(cat(cmds.pop()!, made("\n"), x));
            else cmds.push(x);
            open = /\\$/.test(l.text);
        }
        const body = bang ? join(cont.slice(1), "\n") : separate(cmds);
        const parts = [...r.deps.map(sub), ...(ok && body.text ? [expand(body)] : []), ...r.after.map(sub)];
        return {
            type: "BuildTarget",
            file: r.file,
            key: r.name,
            name: r.name,
            start: r.start,
            end: r.end,
            code: parts.length ? join(parts, "\n") : null,
            reason: ok ? undefined : `the recipe is ${shell} code`,
            dialect: shell === "bash" ? "bash" : "posix",
            dir,
            props: given < r.params.filter((p) => !p.optional).length ? { missingArguments: true } : undefined,
        };
    };
    let i = 0;
    while (i < words.length && /^[\w-]+=/.test(c.args[words[i]] ?? "")) i++;
    if (i >= words.length) {
        const first = j.recipes.get("default") && j.first === "default" ? "default" : j.first;
        if (!first)
            return { configs: [file], steps: [unresolved("just", `no recipe in ${file}`, file)], effects: RUNS };
        steps.push({ target: target(j.recipes.get(first)!, 0) });
    }
    while (i < words.length) {
        const w = c.args[words[i++]];
        if (w === null) {
            for (const r of j.recipes.values())
                steps.push({
                    target: target(r, 0),
                    resolution: "possible",
                    reason: "recipe name computed at run time",
                });
            break;
        }
        const r = j.recipes.get(j.aliases.get(w) ?? w);
        if (!r) {
            const why = j.problems.length ? ` (${j.problems[0]})` : "";
            steps.push(unresolved(w, `no recipe ${w} in ${file}${why}`, file));
            break;
        }
        const inputs: Input[] = [];
        let given = 0;
        for (const p of r.params) {
            const n = p.variadic ? words.length - i : 1;
            for (let k = 0; k < n && i < words.length; k++, given++) {
                inputs.push({ name: `{{${p.name}}}`, arg: words[i] });
                if (p.exported || j.exportAll) inputs.push({ name: p.name, arg: words[i] });
                i++;
            }
        }
        steps.push({ target: target(r, given), inputs });
    }
    return { configs: [file], steps, effects: RUNS };
}

// ---- Task ----
type Tasks = { file: string; tree: Cfg; prefix: string; dir: string };
/** The Taskfile and those it includes by a static local path, with the namespace each is included under. */
function taskfiles(repo: Repo, file: string, prefix: string, dir: string, out: Tasks[], problems: string[]) {
    const tree = repo.config(file, "yaml");
    if (!tree || out.length > 50 || out.some((x) => x.file === file && x.prefix === prefix)) return out;
    out.push({ file, tree, prefix, dir });
    for (const [ns, inc] of at(tree, "includes")?.map ?? []) {
        const p = str(inc.map ? at(inc, "taskfile") : inc);
        if (!p || /\{\{|^\w+:\/\//.test(p)) {
            problems.push(`include ${ns} is not local or is computed`);
            continue;
        }
        const path = posix.join(posix.dirname(file), p);
        const f = repo.has(path) ? path : repo.first(path, TASKFILES);
        const flat = str(at(inc, "flatten")) === "true";
        const d = str(at(inc, "dir"));
        if (f) taskfiles(repo, f, flat ? prefix : `${prefix}${ns}:`, d ? posix.join(dir, d) : dir, out, problems);
        else problems.push(`include ${ns} is not in the repository`);
    }
    return out;
}
const TASKFILES = [
    "Taskfile.yml",
    "taskfile.yml",
    "Taskfile.yaml",
    "taskfile.yaml",
    "Taskfile.dist.yml",
    "taskfile.dist.yml",
    "Taskfile.dist.yaml",
    "taskfile.dist.yaml",
];
function task(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-t --taskfile -d --dir -c --color -C --concurrency -I --interval -o --output --sort --cacert --timeout"
    );
    if (
        o.has(
            "-l",
            "--list",
            "-a",
            "--list-all",
            "--version",
            "-h",
            "--help",
            "-i",
            "--init",
            "-n",
            "--dry",
            "--status",
            "--summary",
            "--completion"
        )
    )
        return null;
    if (o.has("-g", "--global"))
        return { steps: [unresolved("task", "the Taskfile of the home directory")], effects: RUNS };
    const t = o.value("-t", "--taskfile");
    const d = o.value("-d", "--dir");
    const base = d ? inDir(c.cwd, d) : d === null ? "?" : c.cwd;
    const given = t ? inDir(c.cwd, t) : null;
    const file = given
        ? c.repo.has(given)
            ? given
            : c.repo.first(given, TASKFILES)
        : t === null
          ? null
          : c.repo.up(base, TASKFILES);
    if (!file) return { steps: [missing(given ?? inDir(base, TASKFILES[0]))], effects: RUNS };
    const root = d === undefined ? posix.dirname(file) : base;
    const problems: string[] = [];
    const files = taskfiles(c.repo, file, "", root, [], problems);
    if (!files.length) return { configs: [file], steps: [syntaxError(file)], effects: RUNS };
    const all = new Map<string, { from: Tasks; def: Cfg }>();
    for (const from of files)
        for (const [n, def] of at(from.tree, "tasks")?.map ?? []) {
            all.set(from.prefix + n, { from, def });
            for (const a of strings(at(def, "aliases"))) all.set(from.prefix + a.value!, { from, def });
        }
    const inputs: Input[] = [];
    const names: (string | null)[] = [];
    for (const i of o.pos) {
        const m = /^(\w+)=/.exec(c.args[i] ?? "");
        if (m) inputs.push({ name: m[1], arg: i });
        else names.push(c.args[i]);
    }
    const cli = range(o.rest, c.args.length).map((arg) => ({ name: "{{CLI_ARGS}}", arg }));
    const over = new Set([...inputs.map((x) => x.name)]);
    const target = (name: string): Target => {
        const { from, def } = all.get(name)!;
        const text = c.repo.text(from.file)!;
        const vars = (n: string) => at(def, "vars", n) ?? at(from.tree, "vars", n);
        const taskDir = str(at(def, "dir"));
        const dir = taskDir ? (taskDir.includes("{{") ? "?" : inDir(from.dir, taskDir)) : from.dir;
        const expand = (s: Src): Src =>
            replace(s, /\{\{((?:[^}]|\}(?!\}))*)\}\}/g, (m) => {
                const n = /^-?\s*\.(\w+)\s*-?$/.exec(m[1].trim())?.[1];
                if (!n) return UNKNOWN_VALUE;
                if (n === "CLI_ARGS") return { name: "{{CLI_ARGS}}", from: "param" };
                if (n === "TASK") return name;
                if (over.has(n)) return { name: n, from: "env" };
                const v = vars(n);
                // `sh:` variables and templates of other variables are computed.
                if (v) return v.value != null && !v.value.includes("{{") ? v.value : UNKNOWN_VALUE;
                return /^[A-Z_]+$/.test(n) && RESERVED.has(n) ? UNKNOWN_VALUE : { name: n, from: "env" };
            });
        // A call of another task is that command: `task -t FILE name VAR=value`.
        const nested = (x: Cfg): Src => {
            const n = x.map ? at(x, "task") : x;
            if (!n?.string) return made("");
            const src = code(text, n);
            const abs = src.text.startsWith(":");
            const pass = [...(at(x, "vars")?.map ?? [])].flatMap(([k, v]) =>
                v.value != null ? [made(` "${k}=`), code(text, v), made('"')] : []
            );
            const path = dir === "?" ? file : posix.relative(dir, file) || file;
            return cat(made(`task -t ${quote(path)} ${abs ? "" : from.prefix}`), abs ? slice(src, 1) : src, ...pass);
        };
        const body = def.map ? (at(def, "cmds") ?? at(def, "cmd")) : def;
        const cmds = (body?.seq ?? (body ? [body] : [])).flatMap((x): Src[] => {
            if (x.string) return [code(text, x)];
            const deferred = at(x, "defer");
            const y = deferred ?? x;
            if (y.string) return [code(text, y)];
            const cmd = at(y, "cmd");
            return cmd?.string ? [code(text, cmd)] : at(y, "task") ? [nested(y)] : [];
        });
        const deps = (at(def, "deps")?.seq ?? []).map(nested);
        const lines = [...deps, separate(cmds)].filter((x) => x.text.trim());
        return {
            type: "BuildTarget",
            file: from.file,
            key: [`tasks.${name}`, ...[...over].sort()].join("\0"),
            name,
            start: def.key![0],
            end: def.end,
            code: lines.length ? expand(join(lines, "\n")) : null,
            dialect: "bash", // mvdan/sh, Task's built-in interpreter
            dir,
        };
    };
    const steps: Step[] = [];
    for (const n of names.length ? names : ["default"]) {
        if (n === null)
            for (const k of all.keys())
                steps.push({
                    target: target(k),
                    inputs: [...inputs, ...cli],
                    resolution: "possible",
                    reason: "task name computed at run time",
                });
        else if (all.has(n)) steps.push({ target: target(n), inputs: [...inputs, ...cli] });
        else steps.push(unresolved(n, `no task ${n} in ${file}${problems.length ? ` (${problems[0]})` : ""}`, file));
    }
    return { configs: [...new Set(files.map((f) => f.file))], steps, effects: RUNS };
}
const RESERVED = new Set([
    "ROOT_DIR",
    "TASKFILE",
    "TASKFILE_DIR",
    "TASK_DIR",
    "USER_WORKING_DIR",
    "CHECKSUM",
    "TIMESTAMP",
    "TASK_VERSION",
    "ITEM",
    "EXIT_CODE",
    "TASK_EXE",
    "ROOT_TASKFILE",
    "CLI_ARGS_LIST",
    "CLI_FORCE",
    "ALIAS",
]);

// ---- mise ----
const MISE = [
    "mise.toml",
    ".mise.toml",
    "mise/config.toml",
    ".mise/config.toml",
    ".config/mise.toml",
    ".config/mise/config.toml",
];
const MISE_TASKS = ["mise-tasks", ".mise-tasks", "mise/tasks", ".mise/tasks", ".config/mise/tasks"];
function mise(c: Call): Outcome | null {
    const o = options(c.args, "-C --cd -j --jobs -t --tool -E --env -s --shell -o --output --timeout", true);
    const sub = c.args[o.pos[0]];
    if (sub === undefined || sub === null) return null;
    const run = sub === "run" || sub === "r";
    if (["exec", "x"].includes(sub)) {
        const p = c.args.indexOf("--", o.pos[0]);
        return p >= 0 && p + 1 < c.args.length ? { exec: p + 1, effects: RUNS } : { effects: RUNS };
    }
    const cd = o.value("-C", "--cd");
    const dir = cd === undefined ? c.cwd : cd === null ? "?" : inDir(c.cwd, cd);
    const conf = c.repo.up(dir, MISE);
    const root = conf ? dir0(conf) : dir;
    const tree = conf ? c.repo.config(conf) : null;
    const tasks = at(tree, "tasks")?.map;
    if (["install", "i", "use", "up", "upgrade"].includes(sub))
        return { configs: conf ? [conf] : [], effects: ["installs", "network"] };
    const p = run
        ? options(c.args, "-C --cd -j --jobs -t --tool -s --shell -o --output --timeout", true, o.pos[0] + 1)
        : o;
    const nameAt = p.pos[0];
    const name = nameAt === undefined ? undefined : c.args[nameAt];
    if (name === undefined) return null;
    const file =
        name === null
            ? null
            : c.repo.first(
                  root,
                  MISE_TASKS.map((d) => `${d}/${name.replace(/:/g, "/")}`)
              );
    if (!run && !(name && tasks?.has(name)) && !file) return null; // another mise subcommand
    if (conf && !tree) return { configs: [conf], steps: [syntaxError(conf)], effects: RUNS };
    const target = (n: string, args: boolean): Target => {
        const def = tasks!.get(n)!;
        const text = c.repo.text(conf!)!;
        const body = def.map ? at(def, "run") : def;
        const d = str(at(def, "dir"));
        const sh = str(at(def, "shell"));
        const shebang = /^\s*#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(\S+)/.exec(body?.value ?? "");
        const shell = posix.basename(shebang?.[1] ?? sh?.split(" ")[0] ?? "sh");
        const ok = ["sh", "bash", "dash"].includes(shell);
        const list = (body?.seq ?? (body ? [body] : [])).flatMap((x): Src[] =>
            x.string
                ? [code(text, x)]
                : at(x, "task")?.string
                  ? [cat(made("mise run "), code(text, at(x, "task")!))]
                  : []
        );
        // `file`: a script, a repository path or a URL.
        const script = at(def, "file");
        if (script?.string && !script.value!.includes("://"))
            list.push(cat(made(/^\.?\//.test(script.value!) ? "" : "./"), code(text, script)));
        if (args && list.length) list.push(withArgs(list.pop()!));
        const dep = (k: string) => strings(at(def, k)).map((x) => cat(made("mise run "), code(text, x)));
        const parts = [...dep("depends"), ...(ok && list.length ? [separate(list)] : []), ...dep("depends_post")];
        const src = replace(join(parts, "\n"), /\{\{((?:[^}]|\}(?!\}))*)\}\}|\{%[^%]*%\}/g, (m) => {
            const env = /^env\.(\w+)$/.exec((m[1] ?? "").trim());
            return env ? { name: env[1], from: "env" } : UNKNOWN_VALUE;
        });
        return {
            type: "BuildTarget",
            file: conf!,
            key: `tasks.${n}${args ? '\0"$@"' : ""}`,
            name: n,
            start: def.key![0],
            end: def.end,
            code: src.text.trim() ? src : null,
            reason: ok
                ? script?.value?.includes("://")
                    ? "the task is a remote file"
                    : undefined
                : `the task is ${shell} code`,
            dialect: shell === "bash" ? "bash" : "posix",
            dir: d ? (d.includes("{{") ? (/^\{\{\s*cwd\s*\}\}$/.test(d) ? c.cwd : "?") : inDir(root, d)) : root,
        };
    };
    const configs = conf ? [conf] : [];
    const rest = range(p.rest, c.args.length).filter((i) => c.args[i] !== "--");
    if (name === null)
        return {
            configs,
            steps: [...(tasks?.keys() ?? [])].map((n) => ({
                target: target(n, false),
                resolution: "possible" as const,
                reason: "task name computed at run time",
            })),
            effects: RUNS,
        };
    if (tasks?.has(name))
        return { configs, steps: [{ target: target(name, rest.length > 0), args: rest }], effects: RUNS };
    if (file) return { configs, steps: [fileTask(c.repo, file, root, rest)], effects: RUNS };
    return {
        configs,
        steps: [conf ? unresolved(name, `no task ${name} in ${conf}`, conf) : missing(inDir(dir, MISE[0]))],
        effects: RUNS,
    };
}
const dir0 = (conf: string) => {
    const m = MISE.find((n) => conf === n || conf.endsWith(`/${n}`))!;
    return conf.slice(0, -m.length).replace(/\/$/, "") || ".";
};
/** An executable file that is a task: run as a script of the repository. */
function fileTask(repo: Repo, file: string, dir: string, args: number[]): Step {
    const text = repo.text(file)!;
    const nl = text.indexOf("\n");
    return {
        target: {
            type: "BuildTarget",
            file,
            key: "file",
            name: posix.basename(file),
            start: 0,
            end: nl < 0 ? text.length : nl,
            code: withArgs(made(`./${quote(posix.relative(dir, file))}`)),
            dialect: "posix",
            dir,
        },
        args,
    };
}

export const TASK_MODELS: Model[] = [
    { name: "just", commands: ["just"], docs: "https://just.systems/man/en/", resolve: just },
    { name: "task", commands: ["task", "go-task"], docs: "https://taskfile.dev/docs/guide", resolve: task },
    { name: "mise", commands: ["mise"], docs: "https://mise.jdx.dev/tasks/task-configuration.html", resolve: mise },
];
