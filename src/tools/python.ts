// Python project runners: tox, hatch, poe, pdm, pipenv, and the runners of a command in an environment.
import { posix } from "node:path";
import { at, code, parseConfig, str, strings, type Cfg } from "./config.js";
import {
    argv,
    cat,
    join,
    lines,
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
    opaque,
    options,
    range,
    syntaxError,
    unresolved,
    type Call,
    type Model,
    type Outcome,
    type Step,
    type Target,
} from "./types.js";

const RUNS: Outcome["effects"] = ["runs-configuration"];
const INSTALLS: Outcome["effects"] = ["installs", "network"];
const PYPROJECT = "pyproject.toml";
const computed = (what: string) => ({ resolution: "possible" as const, reason: `${what} computed at run time` });

// ---- tox ----
/** `py{39,310}-x, lint` -> the environment names. */
function envNames(list: string): string[] {
    const expand = (s: string): string[] => {
        const m = /\{([^{}]*)\}/.exec(s);
        return m
            ? m[1].split(",").flatMap((x) => expand(s.slice(0, m.index) + x.trim() + s.slice(m.index + m[0].length)))
            : [s];
    };
    return list
        .split(/[\n,](?![^{}]*\})/)
        .map((x) => x.replace(/#.*/, "").trim())
        .filter(Boolean)
        .flatMap(expand);
}
function tox(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-e --env -c --conf --root --workdir --work-dir --result-json -x --override -m --labels -f --factors --skip-env --installpkg -p --parallel --discover --hashseed",
        true
    );
    let sub = o.pos.length ? c.args[o.pos[0]] : undefined;
    if (
        ["list", "l", "config", "c", "quickstart", "q", "schema", "depends", "de", "legacy-devenv"].includes(
            sub ?? ""
        ) ||
        o.has("--version", "-h", "--help", "-l", "--listenvs", "-a", "--listenvs-all", "--showconfig")
    )
        return null;
    if (sub && !["run", "r", "run-parallel", "p", "devenv", "d", "exec", "e"].includes(sub)) sub = undefined;
    const p = sub
        ? options(
              c.args,
              "-e --env -c --conf --root --workdir -x --override -m -f --skip-env --installpkg -p --parallel",
              false,
              o.pos[0] + 1
          )
        : o;
    const get = (...n: string[]) => [...o.all(...n), ...(p === o ? [] : p.all(...n))];
    const conf = get("-c", "--conf").at(-1)?.value;
    const names = ["tox.ini", "setup.cfg", PYPROJECT, "tox.toml"];
    const okay = (f: string) =>
        posix.basename(f) === "tox.ini" || posix.basename(f) === "tox.toml" || /\btox\b/.test(c.repo.text(f) ?? "");
    const inside = conf ? inDir(c.cwd, conf) : null;
    const file =
        inside && c.repo.has(inside)
            ? inside
            : names.map((n) => inDir(inside ?? c.cwd, n)).find((f) => c.repo.has(f) && okay(f));
    if (!file) return { steps: [missing(inside ?? inDir(c.cwd, "tox.ini"))], effects: RUNS };
    const dir = posix.dirname(file);
    const text = c.repo.text(file)!;
    let tree = c.repo.config(file);
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects: RUNS };
    const args = range(p.rest, c.args.length);
    if (sub === "exec" || sub === "e")
        return args.length ? { configs: [file], exec: args[0], effects: RUNS } : { effects: RUNS };
    // An INI text inside pyproject.toml: its own offsets are not the file's, the string's are.
    let source: (x: Cfg) => Src = (x) => verbatim(text, x.start, x.end);
    if (/\.toml$/.test(file)) {
        tree = /pyproject/.test(file) ? (at(tree, "tool", "tox") ?? null) : tree;
        const legacy = at(tree, "legacy_tox_ini");
        if (legacy?.string) {
            const all = code(text, legacy);
            tree = parseConfig(all.text, "ini");
            source = (x) => slice(all, x.start, x.end);
        }
    }
    const native =
        !tree?.map?.has("tox") && !tree?.map?.has("testenv") && !tree?.map?.has("tox:tox") && /\.toml$/.test(file);
    const section = (env: string) => (native ? at(tree, "env", env) : at(tree, `testenv:${env}`));
    const base = native ? at(tree, "env_run_base") : at(tree, "testenv");
    const picked = get("-e", "--env").map((x) => x.value);
    const listed = native
        ? strings(at(tree, "env_list")).map((x) => x.value!)
        : envNames(
              str(at(tree, "tox", "envlist") ?? at(tree, "tox", "env_list") ?? at(tree, "tox:tox", "envlist")) ?? ""
          );
    const envs = picked.length
        ? picked.flatMap((x) => (x === null ? [null] : envNames(x)))
        : listed.length
          ? listed
          : ["py"];
    if (envs.includes("ALL")) envs.splice(0, envs.length, ...listed);

    const passes = args.length > 0;
    const substitute = (s: Src): Src =>
        replace(
            s,
            /\{posargs(?::((?:[^{}]|\{[^{}]*\})*))?\}|\{\[([^\]]+)\](\w+)\}|\{env:(\w+)(?::((?:[^{}]|\{[^{}]*\})*))?\}|\{(\w+)\}|\{:\}/g,
            (m) => {
                if (m[0].startsWith("{posargs")) return passes ? '"$@"' : (m[1] ?? "");
                if (m[4]) return { name: m[4], from: "env" };
                if (m[6] === "envpython") return "python";
                if (m[6] === "toxinidir" || m[6] === "tox_root") return ".";
                if (m[0] === "{:}") return ":";
                return UNKNOWN_VALUE;
            }
        );
    const commands = (v: Cfg | undefined, depth = 0): Src[] => {
        if (!v || depth > 4) return [];
        if (native)
            // Each command is a list of words; `{ replace = "posargs" }` stands for the arguments.
            return (v.seq ?? []).map((cmd) =>
                join(
                    (cmd.seq ?? []).flatMap((w): Src[] => {
                        if (w.string) {
                            const x = substitute(code(text, w));
                            return [
                                x.holes.length
                                    ? cat(made('"'), x, made('"'))
                                    : x.text === '"$@"'
                                      ? x
                                      : made(quote(x.text), w.start, w.end),
                            ];
                        }
                        return str(at(w, "replace")) === "posargs" && passes ? [made('"$@"')] : [];
                    }),
                    " "
                )
            );
        // One command per line; a trailing backslash joins lines.
        const src = replace(source(v), /\\\r?\n\s*/g, () => " ");
        return lines(src).flatMap((l) => {
            let x = trim(l);
            if (!x.text || x.text.startsWith("#")) return [];
            const ref = /^\{\[([^\]]+)\](\w+)\}$/.exec(x.text);
            if (ref) return commands(at(tree, ref[1], ref[2]), depth + 1);
            const factor = /^[\w!,{}.-]+:\s+/.exec(x.text); // `py39: command`
            if (factor) x = slice(x, factor[0].length);
            const dash = /^[-!]\s*/.exec(x.text);
            return [argv(substitute(dash ? slice(x, dash[0].length) : x))];
        });
    };
    const target = (env: string): Target | null => {
        const own = section(env);
        const value = (k: string) => at(own, k) ?? at(base, k);
        const all = ["commands_pre", "commands", "commands_post"].flatMap((k) => commands(value(k)));
        const where = own ?? base;
        if (!where) return null;
        const cd = str(value("changedir") ?? value("change_dir"));
        const from = source(where).at.find((x) => x >= 0) ?? where.start;
        return {
            type: "BuildTarget",
            file,
            key: `testenv:${env}${passes ? '\0"$@"' : ""}`,
            name: env,
            start: where.key && !/pyproject/.test(file) ? where.key[0] : from,
            end: Math.max(from, where.end <= text.length ? where.end : from),
            code: all.length ? join(all, "\n") : null,
            dialect: "bash",
            dir: cd
                ? /[{]/.test(cd.replace(/^\{(toxinidir|tox_root)\}\/?/, ""))
                    ? "?"
                    : inDir(dir, cd.replace(/^\{(toxinidir|tox_root)\}\/?/, "") || ".")
                : dir,
        };
    };
    const sections = [
        ...(native
            ? (at(tree, "env")?.map?.keys() ?? [])
            : [...(tree?.map?.keys() ?? [])].flatMap((k) => (k.startsWith("testenv:") ? [k.slice(8)] : []))),
    ];
    const steps = envs.flatMap((e): Step[] => {
        if (e !== null) {
            const t = target(e);
            return [t ? { target: t, args } : unresolved(e, `no environment ${e} in ${file}`, file)];
        }
        const all = [...new Set([...listed, ...sections])].flatMap((n) => target(n) ?? []);
        return all.map((t) => ({ target: t, args, ...computed("environment") }));
    });
    return { configs: [file], steps, effects: RUNS };
}

// ---- pyproject.toml task tables ----
type Table = { file: string; text: string; tasks: Cfg | undefined; dir: string };
function table(c: Call, dir: string, places: [string, string[]][]): Table | Step {
    for (const [name, path] of places) {
        const file = c.repo.up(dir, [name]);
        const tree = file ? c.repo.config(file) : null;
        if (file && !tree) return syntaxError(file);
        const tasks = at(tree, ...path);
        if (file && (tasks || name === places.at(-1)![0]))
            return { file, text: c.repo.text(file)!, tasks, dir: posix.dirname(file) };
    }
    return missing(inDir(dir, places.at(-1)![0]));
}
const isTable = (t: Table | Step): t is Table => "text" in t;
const entry = (t: Table, name: string, c: Cfg, src: Src | null, args: boolean, more: Partial<Target> = {}): Target => ({
    type: "BuildTarget",
    file: t.file,
    key: `${name}${args ? '\0"$@"' : ""}`,
    name,
    start: c.key?.[0] ?? c.start,
    end: c.end,
    code: src?.text.trim() ? src : null,
    dialect: "posix",
    dir: t.dir,
    ...more,
});

function poe(c: Call): Outcome | null {
    const o = options(c.args, "-C --directory --root -e --executor -X --executor-opt", true);
    if (!o.pos.length || o.has("-h", "--help", "--version", "-d", "--dry-run")) return null;
    const cd = o.value("-C", "--directory", "--root");
    const t = table(c, cd ? inDir(c.cwd, cd) : cd === null ? "?" : c.cwd, [
        ["poe_tasks.toml", ["tool", "poe", "tasks"]],
        ["poe_tasks.toml", ["tasks"]],
        [PYPROJECT, ["tool", "poe", "tasks"]],
    ]);
    if (!isTable(t)) return { steps: [t], effects: RUNS };
    const args = range(o.rest, c.args.length);
    const shellCode = (x: Cfg) => code(t.text, x);
    const cmd = (x: Cfg, pass: boolean) => {
        const line = argv(code(t.text, x), true);
        return pass ? withArgs(line) : line;
    };
    const ref = (x: Cfg) => cat(made("poe "), code(t.text, x));
    /** The code of one task definition; `list`: strings are references to other tasks. */
    const build = (d: Cfg, pass: boolean, item = false, depth = 0): { src: Src[]; reason?: string } => {
        if (depth > 5) return { src: [] };
        if (d.string) return { src: [item ? ref(d) : cmd(d, pass)] };
        const seq = d.seq ?? at(d, "sequence")?.seq ?? at(d, "parallel")?.seq;
        const deps = strings(at(d, "deps")).map(ref);
        if (seq) {
            const kind = str(at(d, "default_item_type"));
            const xs = seq.map((x) =>
                x.string && kind === "cmd"
                    ? { src: [cmd(x, false)] }
                    : x.string && kind === "shell"
                      ? { src: [shellCode(x)] }
                      : build(x, false, true, depth + 1)
            );
            return {
                src: [...deps, ...xs.flatMap((x) => x.src)],
                reason: xs.find((x) => "reason" in x && x.reason)?.reason,
            };
        }
        const one = (k: string) => (at(d, k)?.string ? at(d, k) : undefined);
        const sh = one("shell");
        if (one("cmd")) return { src: [...deps, cmd(one("cmd")!, pass)] };
        if (sh) {
            const by = strings(at(d, "interpreter")).map((x) => x.value!);
            const ok = !by.length || by.some((x) => ["sh", "bash", "posix"].includes(x));
            return ok ? { src: [...deps, shellCode(sh)] } : { src: deps, reason: `the task is ${by[0]} code` };
        }
        if (one("ref")) return { src: [...deps, ref(one("ref")!)] };
        return { src: deps, reason: "the task is Python code" };
    };
    const target = (name: string, d: Cfg, pass: boolean) => {
        const b = build(d, pass);
        const cwd = str(at(d, "cwd"));
        return entry(t, name, d, separate(b.src), pass, {
            reason: b.reason,
            dir: cwd ? (cwd.includes("$") ? "?" : inDir(t.dir, cwd)) : t.dir,
        });
    };
    return named(t, c.args[o.pos[0]], args, target);
}
/** The step for a task looked up by name; a computed name may be any of the table. */
function named(
    t: Table,
    name: string | null | undefined,
    args: number[],
    target: (n: string, d: Cfg, pass: boolean) => Target
): Outcome {
    const configs = [t.file];
    if (name == null)
        return {
            configs,
            steps: [...(t.tasks?.map ?? [])].map(([n, d]) => ({
                target: target(n, d, false),
                ...computed("task name"),
            })),
            effects: RUNS,
        };
    const d = t.tasks?.map?.get(name);
    return {
        configs,
        steps: [
            d
                ? { target: target(name, d, args.length > 0), args }
                : unresolved(name, `no task ${name} in ${t.file}`, t.file),
        ],
        effects: RUNS,
    };
}

const PDM = new Set(
    "add build cache completion config export fix import info init install list lock outdated plugin publish py python remove search self show sync update use venv".split(
        " "
    )
);
function pdm(c: Call): Outcome | null {
    const o = options(c.args, "-c --config -p --project", true);
    const sub = c.args[o.pos[0]];
    if (sub === undefined) return null;
    const pr = o.value("-p", "--project");
    const dir = pr ? inDir(c.cwd, pr) : pr === null ? "?" : c.cwd;
    const t = table(c, dir, [[PYPROJECT, ["tool", "pdm", "scripts"]]]);
    const run = sub === "run";
    const scripts = isTable(t) ? t.tasks?.map : undefined;
    const target = (n: string, d: Cfg, pass: boolean): Target => {
        const tt = t as Table;
        // `{args}` / `{args:default}`: the caller's arguments; without it they are added at the end.
        let placed = false;
        const put = (s: Src) =>
            replace(s, /\{args(?::([^}]*))?\}/g, (m) => ((placed = true), pass ? '"$@"' : (m[1] ?? "")));
        const end = (s: Src) => (pass && !placed ? withArgs(s) : s);
        const word = (x: Cfg) => put(code(tt.text, x));
        const cmd = d.string ? d : at(d, "cmd");
        const wd = str(at(d, "working_dir"));
        const more: Partial<Target> = { dir: wd ? inDir(tt.dir, wd) : tt.dir };
        if (cmd?.string) return entry(tt, n, d, end(argv(word(cmd), true)), pass, more);
        if (cmd?.seq)
            return entry(
                tt,
                n,
                d,
                end(
                    join(
                        strings(cmd).map((x) => made(quote(x.value!), x.start, x.end)),
                        " "
                    )
                ),
                pass,
                more
            );
        const sh = at(d, "shell");
        if (sh?.string) return entry(tt, n, d, end(word(sh)), pass, more);
        const comp = strings(at(d, "composite"));
        if (comp.length)
            // An item is a script of the table or a command, with its arguments.
            return entry(
                tt,
                n,
                d,
                join(
                    comp.map((x) => {
                        const w = argv(word(x), true);
                        return scripts?.has(w.text.split(" ")[0]) ? cat(made("pdm run "), w) : w;
                    }),
                    "\n"
                ),
                pass,
                more
            );
        return entry(tt, n, d, null, pass, { ...more, reason: "the script is a Python call" });
    };
    const hooks = (n: string, args: number[]): Step[] =>
        [`pre_${n}`, n, `post_${n}`].flatMap((x) => {
            const d = scripts?.get(x);
            return d && isTable(t)
                ? [{ target: target(x, d, x === n && args.length > 0), args: x === n ? args : undefined }]
                : [];
        });
    if (sub !== null && !run && PDM.has(sub)) {
        const effects: Outcome["effects"] = ["add", "install", "sync", "update"].includes(sub)
            ? ["installs", "network", ...RUNS!]
            : sub === "publish"
              ? ["publishes", "network", ...RUNS!]
              : sub === "build"
                ? RUNS
                : [];
        const steps = ["install", "lock", "build", "publish"].includes(sub) ? hooks(sub, []) : [];
        return effects!.length ? { configs: isTable(t) ? [t.file] : [], steps, effects } : null;
    }
    const p = run ? options(c.args, "-p --project -s --site-packages --skip -S --working-dir", true, o.pos[0] + 1) : o;
    const nameAt = p.pos[0] ?? (p.rest < c.args.length ? p.rest : undefined);
    if (nameAt === undefined) return null;
    const name = c.args[nameAt];
    const args = range(nameAt + 1, c.args.length);
    if (name !== null && !scripts?.has(name)) return run ? { exec: nameAt, effects: RUNS } : { effects: RUNS };
    if (name === null) return named(t as Table, null, [], target);
    return { configs: [(t as Table).file], steps: hooks(name, args), effects: RUNS };
}

function pipenv(c: Call): Outcome | null {
    const [sub] = c.args;
    if (["install", "sync", "update", "upgrade"].includes(sub ?? ""))
        return { configs: [c.repo.up(c.cwd, ["Pipfile"]) ?? []].flat(), effects: ["installs", "network", ...RUNS!] };
    if (sub !== "run") return null;
    const p = options(c.args, "--python --pypi-mirror", true, 1);
    const i = p.pos[0] ?? (p.rest < c.args.length ? p.rest : undefined);
    if (i === undefined) return null;
    const t = table(c, c.cwd, [["Pipfile", ["scripts"]]]);
    const name = c.args[i];
    if (name !== null && !(isTable(t) && t.tasks?.map?.has(name))) return { exec: i, effects: RUNS };
    if (!isTable(t)) return { steps: [t], effects: RUNS };
    const args = range(i + 1, c.args.length);
    return named(t, name, args, (n, d, pass) => {
        const cmds = strings(d).map((x) => argv(code(t.text, x), true));
        if (pass && cmds.length) cmds.push(withArgs(cmds.pop()!));
        return entry(t, n, d, join(cmds, "\n"), pass, d.map ? { reason: "the script is a Python call" } : {});
    });
}

function hatch(c: Call): Outcome | null {
    const o = options(c.args, "-e --env -p --project --data-dir --cache-dir --config", true);
    const sub = c.args[o.pos[0]];
    if (sub === "build") return builds(c);
    if (["test", "fmt", "version", "docs"].includes(sub ?? "")) return { effects: RUNS };
    if (sub === "publish") return { effects: ["publishes", "network"] };
    if (sub !== "run") return null;
    const p = options(c.args, "-i --include -x --exclude -f --filter", true, o.pos[0] + 1);
    const i = p.pos[0] ?? (p.rest < c.args.length ? p.rest : undefined);
    if (i === undefined) return null;
    const t = table(c, c.cwd, [
        ["hatch.toml", ["envs"]],
        [PYPROJECT, ["tool", "hatch", "envs"]],
    ]);
    if (!isTable(t)) return { steps: [t], effects: RUNS };
    const word = c.args[i];
    const m = /^([\w.+-]*):(.+)$/.exec(word ?? "");
    const opt = o.value("-e", "--env");
    const env = m ? m[1] || "default" : (opt ?? "default");
    const name = word === null ? null : m ? m[2] : word;
    // An environment inherits the scripts of its template (default: `default`).
    const find = (e: string, n: string, depth = 0): Cfg | undefined =>
        at(t.tasks, e, "scripts", n) ??
        at(t.tasks, e, "extra-scripts", n) ??
        (depth < 5 && e !== "default" ? find(str(at(t.tasks, e, "template")) ?? "default", n, depth + 1) : undefined);
    if (name === null)
        return {
            configs: [t.file],
            steps: [unresolved("hatch run", "script name computed at run time", t.file)],
            effects: RUNS,
        };
    const d = find(env, name);
    if (!d)
        return m
            ? {
                  configs: [t.file],
                  steps: [unresolved(name, `no script ${name} in the environment ${env} of ${t.file}`, t.file)],
                  effects: RUNS,
              }
            : { configs: [t.file], exec: i, effects: RUNS };
    const args = range(i + 1, c.args.length);
    const cmds = strings(d).map((x) => {
        let s = trim(code(t.text, x));
        if (/^-\s/.test(s.text)) s = trim(slice(s, 1));
        s = replace(s, /\{args(?::([^}]*))?\}/g, (a) => (args.length ? '"$@"' : (a[1] ?? "")));
        s = replace(s, /\{env:(\w+)(?::[^}]*)?\}|\{(?:root|home|matrix|verbosity)[^}]*\}/g, (a) =>
            a[1] ? { name: a[1], from: "env" } : UNKNOWN_VALUE
        );
        const first = /^\S+/.exec(s.text)?.[0] ?? "";
        return first !== name && find(env, first) ? cat(made(`hatch run ${env}:`), s) : s;
    });
    const target = entry(t, name, d, separate(cmds), args.length > 0);
    return {
        configs: [t.file],
        steps: [{ target: { ...target, key: `envs.${env}.${target.key}`, name: `${env}:${name}` }, args }],
        effects: RUNS,
    };
}

/** A runner of the command in its own arguments, in the project's environment. */
const runner =
    (sub: string[], valued: string): Model["resolve"] =>
    (c) => {
        const o = options(c.args, valued, true);
        let from = 0;
        if (sub.length) {
            if (!sub.includes(c.args[o.pos[0]] ?? "")) return null;
            from = o.pos[0] + 1;
        }
        const p = options(c.args, valued, true, from);
        const i = p.pos[0] ?? (p.rest < c.args.length ? p.rest : undefined);
        return i === undefined ? null : { exec: i, effects: RUNS };
    };
const UV =
    "-p --python --with --with-editable --with-requirements --extra --group --only-group --no-group --no-extra --package --env-file --index --default-index --index-url --extra-index-url --find-links --directory --project --config-file --cache-dir --from --index-strategy --resolution --prerelease --refresh-package --reinstall-package --upgrade-package -P -C --config-setting --color";
const uvRun = runner(["run"], UV);
function uv(c: Call): Outcome | null {
    const o = options(c.args, UV, true);
    const sub = c.args[o.pos[0]];
    if (sub === "run") return uvRun(c);
    if (sub === "tool" && c.args[o.pos[0] + 1] === "run")
        return runner([], UV)({ ...c, args: c.args.map((a, i) => (i <= o.pos[0] + 1 ? "-" + "-x" : a)) });
    if (sub === "sync") return builds(c, INSTALLS);
    if (sub === "build") return builds(c);
    if (sub === "publish") return { effects: ["publishes", "network"] };
    if (sub === "pip" && c.args[o.pos[0] + 1] === "install") return pipInstall(c, o.pos[0] + 2);
    return null;
}
/** Building or installing the project runs its build backend: code of the repository. */
function builds(c: Call, more: Outcome["effects"] = []): Outcome {
    const file = c.repo.up(c.cwd, [PYPROJECT, "setup.py"]);
    return {
        configs: file ? [file] : [],
        steps: [
            opaque(
                file ? posix.basename(file) : PYPROJECT,
                "the build backend runs the project's build code",
                file ?? undefined
            ),
        ],
        effects: [...more, ...RUNS!],
    };
}
function pipInstall(c: Call, from: number): Outcome {
    const args = c.args.slice(from);
    const has = (re: RegExp) => args.some((a) => a !== null && re.test(a));
    if (has(/^(\.{1,2}([/[].*)?|-e|--editable)$/)) return builds(c, INSTALLS);
    return { effects: [...INSTALLS!, ...(has(/^(-r|--requirement)$/) ? RUNS! : [])] };
}
function poetry(c: Call): Outcome | null {
    const o = options(c.args, "-C --directory -P --project", true);
    const sub = c.args[o.pos[0]];
    if (sub === "install" || sub === "sync" || sub === "update") return builds(c, INSTALLS);
    if (sub === "build") return builds(c);
    if (sub === "publish") return { effects: ["publishes", "network"] };
    return runner(["run"], "-C --directory -P --project")(c);
}

export const PYTHON_MODELS: Model[] = [
    { name: "tox", commands: ["tox"], docs: "https://tox.wiki/en/latest/reference/config.html", resolve: tox },
    {
        name: "hatch",
        commands: ["hatch"],
        docs: "https://hatch.pypa.io/latest/config/environment/overview/#scripts",
        resolve: hatch,
    },
    { name: "poe", commands: ["poe"], docs: "https://poethepoet.natn.io/tasks/index.html", resolve: poe },
    { name: "pdm", commands: ["pdm"], docs: "https://pdm-project.org/latest/usage/scripts/", resolve: pdm },
    { name: "pipenv", commands: ["pipenv"], docs: "https://pipenv.pypa.io/en/latest/scripts.html", resolve: pipenv },
    { name: "poetry", commands: ["poetry"], docs: "https://python-poetry.org/docs/cli/#run", resolve: poetry },
    { name: "uv", commands: ["uv"], docs: "https://docs.astral.sh/uv/reference/cli/#uv-run", resolve: uv },
    { name: "uvx", commands: ["uvx"], docs: "https://docs.astral.sh/uv/guides/tools/", resolve: runner([], UV) },
    {
        name: "pip",
        commands: ["pip", "pip3"],
        docs: "https://pip.pypa.io/en/stable/cli/pip_install/",
        resolve: (c) => (c.args[0] === "install" ? pipInstall(c, 1) : null),
    },
];
