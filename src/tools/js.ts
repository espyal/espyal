// Package scripts and the task runners built on them: npm, pnpm, yarn, bun, turbo, nx, lerna, deno.
import { posix } from "node:path";
import { at, code, str, strings, type Cfg } from "./config.js";
import { cat, join, made, separate, trim, withArgs, type Src } from "./source.js";
import {
    globRe,
    inDir,
    missing,
    options,
    range,
    syntaxError,
    unresolved,
    type Call,
    type Model,
    type Outcome,
    type Repo,
    type Step,
    type Target,
} from "./types.js";

const PACKAGE = "package.json";
type Run = { args?: number[]; hooks: boolean; optional?: boolean; possible?: string };

function script(repo: Repo, file: string, name: string, args: boolean): Target | null {
    const c = at(repo.config(file), "scripts", name);
    if (!c?.string) return null;
    const src = code(repo.text(file)!, c);
    return {
        type: "BuildTarget",
        file,
        key: `scripts.${name}${args ? '\0"$@"' : ""}`,
        name,
        start: c.key![0],
        end: c.end,
        code: args ? withArgs(src) : src,
        dialect: "posix",
        dir: posix.dirname(file),
    };
}
/** `run NAME`: the script, and its pre and post scripts. A computed name: any script of the package. */
function runScript(repo: Repo, file: string, name: string | null, o: Run): Step[] {
    const pkg = repo.config(file);
    if (!pkg) return [repo.has(file) ? syntaxError(file) : missing(file)];
    const all = [...(at(pkg, "scripts")?.map?.keys() ?? [])];
    if (name === null)
        return all.map((n) => ({
            target: script(repo, file, n, false) ?? undefined,
            resolution: "possible" as const,
            reason: "script name computed at run time",
        }));
    if (!all.includes(name)) return o.optional ? [] : [unresolved(name, `no script "${name}" in ${file}`, file)];
    return [...(o.hooks ? [`pre${name}`] : []), name, ...(o.hooks ? [`post${name}`] : [])].flatMap((n) => {
        const args = n === name && o.args?.length ? o.args : undefined;
        const target = script(repo, file, n, !!args);
        return target
            ? [{ target, args, ...(o.possible ? { resolution: "possible" as const, reason: o.possible } : {}) }]
            : [];
    });
}
const lifecycle = (repo: Repo, file: string, names: string): Step[] =>
    names.split(" ").flatMap((n) => runScript(repo, file, n, { hooks: false, optional: true }));

/** The package.json files of the workspace packages under `root` (npm / yarn / bun `workspaces`, pnpm-workspace.yaml). */
function workspaces(repo: Repo, root: string): string[] {
    const w = at(repo.config(posix.join(root, PACKAGE)), "workspaces");
    const globs = [
        ...strings(w?.map ? at(w, "packages") : w),
        ...strings(at(repo.config(posix.join(root, "pnpm-workspace.yaml")), "packages")),
    ].map((c) => c.value!);
    const yes = globs.filter((x) => !x.startsWith("!")).map(globRe);
    const no = globs.filter((x) => x.startsWith("!")).map((x) => globRe(x.slice(1)));
    if (!yes.length) return [];
    return [...repo.paths].filter((p) => {
        if (posix.basename(p) !== PACKAGE) return false;
        const dir = posix.relative(root, posix.dirname(p));
        return dir !== "" && !dir.startsWith("..") && yes.some((r) => r.test(dir)) && !no.some((r) => r.test(dir));
    });
}
/** The workspace packages a selector names (a package name, a directory, or a glob of either). */
function selected(repo: Repo, root: string, files: string[], sel: string): string[] {
    const name = sel.replace(/^\{(.*)\}$/, "$1").replace(/^\.\.\.|\.\.\.$/g, "");
    const re = globRe(name);
    return files.filter((f) => {
        const dir = posix.relative(root, posix.dirname(f));
        return (
            str(at(repo.config(f), "name")) === name || re.test(str(at(repo.config(f), "name")) ?? "") || re.test(dir)
        );
    });
}
const rootDir = (repo: Repo, dir: string) => {
    // The closest directory above that declares workspaces, else the closest package.
    let best: string | null = null;
    for (let f = repo.up(dir, [PACKAGE]); f;) {
        const d = posix.dirname(f);
        best ??= d;
        if (at(repo.config(f), "workspaces") || repo.has(posix.join(d, "pnpm-workspace.yaml"))) return d;
        if (d === ".") break;
        f = repo.up(posix.dirname(d), [PACKAGE]);
    }
    return best;
};

const NPM_VALUED =
    "--prefix -C --dir --cwd --workspace -w --filter -F --cache --registry --tag --userconfig --loglevel --access --otp --omit --include --script-shell --config --modules-dir --store-dir --lockfile-dir --concurrency --network-concurrency --cache-folder";
const INSTALL: Record<string, string> = {
    npm: "preinstall install postinstall prepublish preprepare prepare postprepare",
    pnpm: "pnpm:devPreinstall preinstall install postinstall prepublish preprepare prepare postprepare",
    yarn: "preinstall install postinstall prepublish prepare",
    bun: "preinstall install postinstall preprepare prepare postprepare",
};
const PUBLISH = "prepublishOnly prepack prepare postpack publish postpublish";
// Subcommands that are not scripts of the package (`yarn <name>` / `pnpm <name>` / `bun <name>` run a script else).
const COMMANDS: Record<string, Set<string>> = {
    pnpm: new Set(
        "add update up upgrade remove rm uninstall un link ln unlink import rebuild rb prune fetch dedupe patch patch-commit patch-remove audit licenses outdated list ls why bin root config c set get setup store env server deploy init doctor help self-update approve-builds ignored-builds cache cat-file cat-index find-hash completion login logout whoami view info search owner dist-tag deprecate runtime sbom".split(
            " "
        )
    ),
    yarn: new Set(
        "add audit autoclean bin cache check config constraints create dedupe explain generate-lock-entry global help import info init licenses link list login logout node npm outdated owner patch patch-commit plugin policies rebuild remove search self-update set stage tag team unlink unplug up upgrade upgrade-interactive version versions why".split(
            " "
        )
    ),
    bun: new Set(
        "add update remove rm link unlink pm outdated init create upgrade audit info why patch patch-commit repl".split(
            " "
        )
    ),
};
const berry = (repo: Repo, dir: string) => {
    const root = rootDir(repo, dir) ?? dir;
    const pm = str(at(repo.config(posix.join(root, PACKAGE)), "packageManager")) ?? "";
    return /^yarn@([2-9]|\d\d)/.test(pm) || repo.has(posix.join(root, ".yarnrc.yml"));
};

function packageManager(c: Call): Outcome | null {
    const tool = c.name;
    const { repo, args } = c;
    // npm reads its options anywhere before `--`; the others only before the command and the script name.
    const o = options(args, NPM_VALUED, tool !== "npm");
    const cmdAt = o.pos[0];
    const command = cmdAt === undefined ? (tool === "yarn" ? "install" : undefined) : args[cmdAt];
    if (command === undefined || o.has("--version", "-v", "--help", "-h")) return null;
    const p = tool === "npm" ? o : options(args, NPM_VALUED, true, (cmdAt ?? args.length - 1) + 1);
    const operands = tool === "npm" ? o.pos.slice(1) : p.pos;
    const has = (...n: string[]) => o.has(...n) || p.has(...n);
    const value = (...n: string[]) => p.value(...n) ?? o.value(...n);
    const dirOpt = value("--prefix", "-C", "--dir", "--cwd");
    const dir = dirOpt === undefined ? c.cwd : dirOpt === null ? "?" : inDir(c.cwd, dirOpt);
    const found = repo.up(dir, [PACKAGE]) ?? inDir(dir, PACKAGE);
    const ignore = has("--ignore-scripts");
    const wrap = (steps: Step[], effects: Outcome["effects"] = ["runs-configuration"]): Outcome => ({
        configs: repo.has(found) ? [found] : [],
        steps,
        effects,
    });
    const hooks = !ignore && !(tool === "yarn" && berry(repo, dir));

    // Which packages: the closest one, or those a workspace option selects.
    const all = has("--workspaces", "-ws", "-r", "--recursive");
    const sel = [...o.all("--workspace", "-w", "--filter", "-F"), ...(p === o ? [] : p.all("--filter", "-F"))];
    const packages = (): { file: string; possible?: string }[] => {
        const root = rootDir(repo, dir);
        if (root === null || (!all && !sel.length) || (tool === "pnpm" && has("-w", "--workspace-root") && !all))
            return [{ file: found }];
        const files = workspaces(repo, root);
        if (!sel.length) return files.map((file) => ({ file }));
        const hit = sel.flatMap((s) =>
            s.value && !/[[!]/.test(s.value)
                ? selected(repo, root, files, s.value).map((file) => ({ file }))
                : files.map((file) => ({ file, possible: "workspace selection not static" }))
        );
        return hit.length ? hit : files.map((file) => ({ file, possible: "workspace selection not resolved" }));
    };
    const run = (name: string | null, rest: number[], optional = has("--if-present") || all): Outcome => {
        const ps = packages();
        const steps = ps.flatMap((x) =>
            runScript(repo, x.file, name, {
                args: rest,
                hooks,
                optional: optional || ps.length > 1,
                possible: x.possible,
            })
        );
        return wrap(steps);
    };
    const passed = () =>
        tool === "npm" ? [...operands.slice(1), ...range(o.rest, args.length)] : range(p.rest, args.length);

    if (["exec", "x", "dlx"].includes(command ?? "")) {
        if (tool === "npm") {
            const call = value("-c", "--call");
            const first = operands[0] ?? (o.rest < args.length ? o.rest : undefined);
            return first === undefined || call !== undefined
                ? { effects: ["runs-configuration"] }
                : { exec: first, effects: ["runs-configuration"] };
        }
        const first = p.pos[0] ?? (p.rest < args.length ? p.rest : undefined);
        return first === undefined ? null : { exec: first, effects: ["runs-configuration"] };
    }
    if (tool === "yarn" && command === "workspace") {
        const root = rootDir(repo, dir);
        const name = args[cmdAt + 1];
        const files = root === null || !name ? [] : selected(repo, root, workspaces(repo, root), name);
        let i = cmdAt + 2;
        if (args[i] === "run") i++;
        const s = args[i];
        if (s === undefined) return null;
        if (!files.length) return wrap([unresolved(name ?? "workspace", "workspace not found in the repository")]);
        return wrap(files.flatMap((f) => runScript(repo, f, s, { args: range(i + 1, args.length), hooks })));
    }
    if (tool === "yarn" && command === "workspaces") {
        const i = args.indexOf("run", cmdAt);
        const root = rootDir(repo, dir);
        if (i < 0 || args[i + 1] === undefined || root === null) return { effects: ["runs-configuration"] };
        return wrap(workspaces(repo, root).flatMap((f) => runScript(repo, f, args[i + 1], { hooks, optional: true })));
    }
    if (["run", "run-script", "rum", "urn"].includes(command ?? "")) {
        const s = operands[0] ?? (tool === "npm" ? undefined : p.pos[0]);
        if (s === undefined) return null; // lists the scripts
        const name = args[s];
        // `yarn run eslint`, `bun run tool`: a binary of the dependencies when no script has the name.
        if (tool !== "npm" && name && !scriptsOf(repo, found).has(name) && !all && !sel.length) {
            if (tool === "bun" && /[./]/.test(name)) return { effects: ["runs-configuration"] };
            if (repo.has(found)) return { exec: s, effects: ["runs-configuration"] };
        }
        return run(name, passed());
    }
    const short: Record<string, string> = { test: "test", t: "test", tst: "test", start: "start" };
    if (tool === "npm") Object.assign(short, { stop: "stop", restart: "restart" });
    if (command !== null && Object.hasOwn(short, command) && !(tool === "bun" && command === "test"))
        return run(
            short[command],
            tool === "npm" ? [...operands, ...range(o.rest, args.length)] : range(cmdAt + 1, args.length)
        );
    if (
        ["install", "i", "ci", "clean-install", "install-clean", "add", "it", "install-test", "cit"].includes(command!)
    ) {
        const effects: Outcome["effects"] = ["installs", "network"];
        // With package names, the package's own lifecycle scripts do not run.
        if (command === "add" || operands.length || has("-g", "--global", "--location")) return { effects };
        if (ignore) return { configs: repo.has(found) ? [found] : [], effects };
        const steps = repo.has(found) ? lifecycle(repo, found, INSTALL[tool]) : [missing(found)];
        if (["it", "install-test", "cit"].includes(command!)) steps.push(...run("test", []).steps!);
        return wrap(steps, [...effects, "runs-configuration"]);
    }
    if (command === "publish" || command === "pack" || (command === "npm" && args[cmdAt + 1] === "publish")) {
        const names = command === "pack" ? "prepack prepare postpack" : PUBLISH;
        const effects: Outcome["effects"] = command === "pack" ? [] : ["publishes", "network"];
        // `npm publish x.tgz` publishes a file that is already packed.
        if (ignore || operands.length || !repo.has(found)) return { effects };
        return wrap(lifecycle(repo, found, names), [...effects, "runs-configuration"]);
    }
    if (command === "version" && tool === "npm" && !ignore)
        return operands.length ? wrap(lifecycle(repo, found, "preversion version postversion")) : null;
    if (command === "rebuild" || command === "rb") return { effects: ["runs-configuration"] };
    if (tool === "npm" || (command !== null && COMMANDS[tool].has(command))) return null;
    // `pnpm build`, `yarn build`, `bun build.ts`: a script, else a binary of the dependencies.
    if (command === null) return run(null, []);
    if (scriptsOf(repo, found).has(command) || all || sel.length) return run(command, range(cmdAt + 1, args.length));
    if (tool === "bun") return command === "test" || /[./]/.test(command) ? { effects: ["runs-configuration"] } : null;
    return { exec: cmdAt, effects: ["runs-configuration"] };
}
const scriptsOf = (repo: Repo, file: string) => new Set(at(repo.config(file), "scripts")?.map?.keys() ?? []);

/** `npx [options] command`: the command itself, from the dependencies or downloaded. */
function npx(c: Call): Outcome | null {
    const o = options(c.args, "-p --package -c --call -w --workspace --registry --userconfig --cache", true);
    if (o.has("-c", "--call", "--version", "--help")) return { effects: ["runs-configuration"] };
    const first = o.pos[0] ?? (o.rest < c.args.length ? o.rest : undefined);
    return first === undefined ? null : { exec: first, effects: ["runs-configuration"] };
}

/** Every workspace package that has the script; the root package only in a repository without workspaces, or where
 * `own` says so (its script is usually the one that starts the tool). */
function everywhere(
    repo: Repo,
    root: string,
    names: string[],
    possible?: string,
    args?: number[],
    own: (name: string) => boolean = () => false
): Step[] {
    const packages = workspaces(repo, root).filter(repo.has);
    return names.flatMap((n) => {
        const files = packages.length && !own(n) ? packages : [posix.join(root, PACKAGE), ...packages].filter(repo.has);
        const steps = files.flatMap((f) => runScript(repo, f, n, { hooks: true, optional: true, possible, args }));
        return steps.length ? steps : [unresolved(n, `no package has a script "${n}"`)];
    });
}
/** The tasks `names` depend on (`dependsOn`, any package), dependencies first. */
function closure(deps: (name: string) => string[], names: string[]): string[] {
    const out = new Set<string>();
    const seen = new Set<string>();
    const visit = (n: string) => {
        if (seen.has(n)) return;
        seen.add(n);
        deps(n).forEach(visit);
        out.add(n);
    };
    names.forEach(visit);
    return [...out];
}

function turbo(c: Call): Outcome | null {
    const valued =
        "--filter -F --concurrency --cwd --cache-dir --log-order --log-prefix --output-logs --token --team --env-mode --ui --profile";
    const o = options(c.args, valued);
    let names = o.pos.map((i) => c.args[i]);
    const RESERVED =
        "daemon login logout link unlink prune gen generate query scan telemetry bin ls info watch boundaries docs devtools completion";
    if (names[0] === "run") names = names.slice(1);
    else if (names[0] && RESERVED.split(" ").includes(names[0])) return null;
    const cwd = o.value("--cwd");
    const conf = c.repo.up(cwd ? inDir(c.cwd, cwd) : cwd === null ? "?" : c.cwd, ["turbo.json", "turbo.jsonc"]);
    if (!names.length) return null;
    if (!conf) return { steps: [missing(inDir(c.cwd, "turbo.json"))], effects: ["runs-configuration"] };
    const root = posix.dirname(conf);
    const tree = c.repo.config(conf);
    if (!tree) return { configs: [conf], steps: [syntaxError(conf)], effects: ["runs-configuration"] };
    const tasks = at(tree, "tasks") ?? at(tree, "pipeline");
    const plain = (n: string) => n.replace(/^\^/, "").replace(/^.*#/, "");
    const deps = (n: string) => strings(at(tasks, n, "dependsOn")).map((d) => plain(d.value!));
    const computed = names.includes(null);
    const wanted = computed
        ? [...(tasks?.map?.keys() ?? [])].map(plain)
        : closure(deps, (names as string[]).map(plain));
    const filter = o.has("--filter", "-F", "--affected");
    const possible = computed ? "task name computed at run time" : filter ? "packages selected by a filter" : undefined;
    const args = o.rest < c.args.length ? range(o.rest, c.args.length) : undefined;
    return {
        configs: [conf],
        steps: everywhere(c.repo, root, wanted, possible, args, (n) => !!at(tasks, `//#${n}`)),
        effects: ["runs-configuration"],
    };
}

function lerna(c: Call): Outcome | null {
    const o = options(c.args, "--scope --ignore --concurrency --npm-client --since --loglevel");
    const cmd = c.args[o.pos[0]];
    const conf = c.repo.up(c.cwd, ["lerna.json"]);
    const configs = conf ? [conf] : [];
    if (cmd === "publish") return { configs, effects: ["publishes", "network", "runs-configuration"] };
    if (cmd !== "run") return cmd === "exec" && o.rest < c.args.length ? { exec: o.rest } : null;
    const root = conf ? posix.dirname(conf) : rootDir(c.repo, c.cwd);
    const name = c.args[o.pos[1]];
    if (root === null) return { steps: [missing(inDir(c.cwd, "lerna.json"))], effects: ["runs-configuration"] };
    if (!name) return { configs, steps: [unresolved("lerna run", "script name computed at run time")] };
    const filter = o.has("--scope", "--ignore", "--since") ? "packages selected by a filter" : undefined;
    return { configs, steps: everywhere(c.repo, root, [name], filter), effects: ["runs-configuration"] };
}

/** Nx projects: directories with a project.json or a package.json, by name. */
function nxProjects(repo: Repo, root: string) {
    const out = new Map<string, { dir: string; project?: string; pkg?: string }>();
    const dirs = new Set(
        [...repo.paths].filter((p) => /(^|\/)(project|package)\.json$/.test(p)).map((p) => posix.dirname(p))
    );
    for (const dir of dirs) {
        const project = repo.first(dir, ["project.json"]) ?? undefined;
        const pkg = repo.first(dir, [PACKAGE]) ?? undefined;
        if (dir !== root && posix.relative(root, dir).startsWith("..")) continue;
        const name =
            str(at(repo.config(project ?? ""), "name")) ??
            str(at(repo.config(pkg ?? ""), "nx", "name")) ??
            str(at(repo.config(pkg ?? ""), "name")) ??
            posix.basename(dir);
        out.set(name, { dir, project, pkg });
    }
    return out;
}
function nx(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-t --target --targets -p --project --projects -c --configuration --exclude --parallel --base --head --files --output-style --runner --maxParallel"
    );
    const [a, b] = o.pos.map((i) => c.args[i]);
    const conf = c.repo.up(c.cwd, ["nx.json"]);
    if (
        a === undefined ||
        (a &&
            /^(graph|dep-graph|format:.*|migrate|report|list|reset|init|connect|daemon|show|sync.*|view-logs|login|g|generate|add|repair|import|watch|fix-ci|start-ci-run)$/.test(
                a
            ))
    )
        return null;
    const effects: Outcome["effects"] = ["runs-configuration"];
    if (a === "release") return { configs: conf ? [conf] : [], effects: [...effects, "publishes"] };
    if (!conf) return { steps: [missing(inDir(c.cwd, "nx.json"))], effects };
    const root = posix.dirname(conf);
    const projects = nxProjects(c.repo, root);
    let targets: (string | null)[];
    let only: string | null = null;
    let possible: string | undefined;
    if (a === "run-many" || a === "affected") {
        // `-t build test`: the names after the first are operands.
        const t = o.all("-t", "--target", "--targets").map((x) => x.value);
        targets = [...t.flatMap((x) => x?.split(",") ?? [null]), ...o.pos.slice(1).map((i) => c.args[i])];
        if (a === "affected") possible = "projects affected by a change";
        else if (o.has("-p", "--projects", "--exclude")) possible = "projects selected by a filter";
    } else if (a === "run") {
        const m = /^(.+?):([^:]+)/.exec(b ?? "");
        targets = [m ? m[2] : null];
        only = m?.[1] ?? null;
    } else {
        targets = [a];
        only = b ?? o.value("--project", "-p") ?? null;
    }
    if (targets.some((t) => t === null))
        return { configs: [conf], steps: [unresolved("nx", "target name computed at run time")], effects };
    const def = (p: { project?: string; pkg?: string }, t: string) =>
        [p.project, p.pkg].flatMap((f, i) => {
            const d = f && at(c.repo.config(f), ...(i ? ["nx"] : []), "targets", t);
            return d ? [{ file: f, def: d }] : [];
        })[0];
    const steps: Step[] = [];
    const seen = new Set<string>();
    const visit = (name: string, t: string) => {
        const p = projects.get(name)!;
        if (seen.has(`${name}:${t}`)) return false;
        seen.add(`${name}:${t}`);
        const d = def(p, t);
        // The scripts of the root package are targets only when it has an "nx" section.
        const own = p.pkg && scriptsOf(c.repo, p.pkg).has(t) && (p.dir !== root || !!at(c.repo.config(p.pkg), "nx"));
        if (!d && !own) return false;
        for (const dep of strings(at(d?.def, "dependsOn")).map((x) => x.value!))
            if (dep.startsWith("^")) for (const q of projects.keys()) visit(q, dep.slice(1));
            else visit(name, dep);
        const flags = possible ? { resolution: "possible" as const, reason: possible } : {};
        const executor = str(at(d?.def, "executor"));
        const opts = at(d?.def, "options");
        const cmds = d
            ? [at(d.def, "command"), at(opts, "command"), ...(at(opts, "commands")?.seq ?? [])]
                  .map((x) => (x?.map ? at(x, "command") : x))
                  .filter((x): x is Cfg => !!x?.string)
            : [];
        if (d && cmds.length) {
            const cwd = str(at(opts, "cwd"));
            const text = c.repo.text(d.file!)!;
            const target: Target = {
                type: "BuildTarget",
                file: d.file!,
                key: `targets.${t}`,
                name: `${name}:${t}`,
                start: d.def.key![0],
                end: d.def.end,
                code: separate(cmds.map((x) => code(text, x))),
                dialect: "posix",
                dir: cwd ? inDir(root, cwd) : root,
            };
            steps.push({ target, ...flags });
        } else if (p.pkg && (own || executor === "nx:run-script"))
            steps.push(...runScript(c.repo, p.pkg, str(at(opts, "script")) ?? t, { hooks: true, possible }));
        else steps.push(unresolved(`${name}:${t}`, `executor ${executor ?? "not declared"} not modelled`, d?.file));
        return true;
    };
    for (const t of targets as string[]) {
        let hit = false;
        for (const name of only !== null && projects.has(only) ? [only] : only !== null ? [] : projects.keys())
            hit = visit(name, t) || hit;
        if (!hit) steps.push(unresolved(t, `no project declares the target "${t}" (a plugin may infer it)`, conf));
    }
    return { configs: [conf], steps, effects };
}

function deno(c: Call): Outcome | null {
    const [sub] = c.args;
    if (sub !== "task") return null; // other subcommands run a file: the interpreter's
    const o = options(c.args, "-c --config --cwd -f --filter", true, 1);
    const cwd = o.value("--cwd");
    const conf = o.value("-c", "--config");
    const dir = cwd === undefined ? c.cwd : cwd === null ? "?" : inDir(c.cwd, cwd);
    const file = conf ? inDir(c.cwd, conf) : c.repo.up(dir, ["deno.json", "deno.jsonc", PACKAGE]);
    if (!o.pos.length) return null;
    const effects: Outcome["effects"] = ["runs-configuration"];
    if (!file || !c.repo.has(file)) return { steps: [missing(file ?? inDir(dir, "deno.json"))], effects };
    const tree = c.repo.config(file);
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects };
    const name = c.args[o.pos[0]];
    const rest = range(o.rest, c.args.length);
    const tasks = at(tree, "tasks");
    if (name && !tasks?.map?.has(name)) {
        const pkg = posix.basename(file) === PACKAGE ? file : c.repo.first(posix.dirname(file), [PACKAGE]);
        if (pkg && scriptsOf(c.repo, pkg).has(name))
            return { configs: [pkg], steps: runScript(c.repo, pkg, name, { args: rest, hooks: true }), effects };
        return { configs: [file], steps: [unresolved(name, `no task "${name}" in ${file}`, file)], effects };
    }
    const target = (n: string, args: boolean): Target => {
        const t = tasks!.map!.get(n)!;
        const cmd = t.map ? at(t, "command") : t;
        const deps = strings(at(t, "dependencies"));
        const text = c.repo.text(file)!;
        const main = cmd?.string ? code(text, cmd) : null;
        const lines: Src[] = [
            ...deps.map((d) => cat(made("deno task "), trim(code(text, d)))),
            ...(main ? [args ? withArgs(main) : main] : []),
        ];
        return {
            type: "BuildTarget",
            file,
            key: `tasks.${n}${args ? '\0"$@"' : ""}`,
            name: n,
            start: t.key![0],
            end: t.end,
            code: lines.length ? join(lines, "\n") : null,
            dialect: "posix",
            dir: cwd ? dir : posix.dirname(file),
        };
    };
    const steps: Step[] = name
        ? [{ target: target(name, rest.length > 0), args: rest }]
        : [...(tasks?.map?.keys() ?? [])].map((n) => ({
              target: target(n, false),
              resolution: "possible" as const,
              reason: "task name computed at run time",
          }));
    return { configs: [file], steps, effects };
}

function composer(c: Call): Outcome | null {
    const o = options(c.args, "-d --working-dir");
    const wd = o.value("-d", "--working-dir");
    const dir = wd === undefined ? c.cwd : wd === null ? "?" : inDir(c.cwd, wd);
    const file = inDir(dir, "composer.json");
    const cmd = c.args[o.pos[0]];
    if (cmd === undefined) return null;
    const effects: Outcome["effects"] = ["runs-configuration"];
    const events: Record<string, string> = {
        install: "pre-install-cmd pre-autoload-dump post-autoload-dump post-install-cmd",
        i: "pre-install-cmd pre-autoload-dump post-autoload-dump post-install-cmd",
        update: "pre-update-cmd pre-autoload-dump post-autoload-dump post-update-cmd",
        u: "pre-update-cmd pre-autoload-dump post-autoload-dump post-update-cmd",
        "dump-autoload": "pre-autoload-dump post-autoload-dump",
        archive: "pre-archive-cmd post-archive-cmd",
        status: "pre-status-cmd post-status-cmd",
    };
    const tree = c.repo.config(file);
    const scripts = at(tree, "scripts");
    const run = cmd === "run-script" || cmd === "run";
    if (cmd === null) return null;
    if (!run && !Object.hasOwn(events, cmd) && !scripts?.map?.has(cmd))
        return cmd === "require" ? { effects: ["installs", "network"] } : null;
    if (!c.repo.has(file)) return { steps: [missing(file)], effects };
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects };
    if (o.has("--no-scripts")) return { configs: [file], effects: ["installs", "network"] };
    const rest = [...o.pos.slice(run ? 2 : 1), ...range(o.rest, c.args.length)];
    const target = (n: string, args: boolean): Target | null => {
        const s = scripts?.map?.get(n);
        if (!s) return null;
        const text = c.repo.text(file)!;
        let reason: string | undefined;
        const cmds = strings(s).flatMap((x) => {
            const src = trim(code(text, x));
            // `@name`: another script; `@php`, `@composer`: the program; `@putenv`: a setting. `Class::method`: PHP.
            if (/^[\w\\]+::\w+$/.test(src.text)) return ((reason = "PHP callbacks are not analysed"), []);
            if (src.text.startsWith("@putenv ")) return [];
            const m = /^@(\S+)/.exec(src.text);
            if (!m) return [src];
            const tail = cat({ text: src.text.slice(1), at: src.at.slice(1), holes: [] });
            return [["php", "composer"].includes(m[1]) ? tail : cat(made("composer run-script "), tail)];
        });
        return {
            type: "BuildTarget",
            file,
            key: `scripts.${n}${args ? '\0"$@"' : ""}`,
            name: n,
            start: s.key![0],
            end: s.end,
            code: cmds.length ? separate(args ? cmds.map((x) => (reason ? x : withArgs(x))) : cmds) : null,
            reason,
            dialect: "posix",
            dir,
        };
    };
    if (run || !Object.hasOwn(events, cmd)) {
        const name = run ? c.args[o.pos[1]] : cmd;
        if (name === undefined) return null;
        const t = name && target(name, rest.length > 0);
        const steps = t
            ? [{ target: t, args: rest }]
            : [
                  unresolved(
                      name ?? "script",
                      name ? `no script "${name}" in ${file}` : "script name computed at run time",
                      file
                  ),
              ];
        return { configs: [file], steps, effects };
    }
    return {
        configs: [file],
        steps: events[cmd].split(" ").flatMap((n) => {
            const t = target(n, false);
            return t ? [{ target: t }] : [];
        }),
        effects: ["installs", "network", "runs-configuration"],
    };
}

const NPM_DOCS = "https://docs.npmjs.com/cli/using-npm/scripts";
export const JS_MODELS: Model[] = [
    { name: "npm", commands: ["npm"], docs: NPM_DOCS, resolve: packageManager },
    { name: "pnpm", commands: ["pnpm"], docs: "https://pnpm.io/cli/run", resolve: packageManager },
    {
        name: "yarn",
        commands: ["yarn", "yarnpkg"],
        docs: "https://classic.yarnpkg.com/lang/en/docs/cli/run/",
        resolve: (c) => packageManager({ ...c, name: "yarn" }),
    },
    { name: "bun", commands: ["bun"], docs: "https://bun.com/docs/runtime", resolve: packageManager },
    { name: "npx", commands: ["npx", "bunx", "pnpx"], docs: "https://docs.npmjs.com/cli/commands/npx", resolve: npx },
    { name: "turbo", commands: ["turbo"], docs: "https://turborepo.dev/docs/reference/configuration", resolve: turbo },
    { name: "nx", commands: ["nx"], docs: "https://nx.dev/docs/reference/project-configuration", resolve: nx },
    {
        name: "lerna",
        commands: ["lerna"],
        docs: "https://github.com/lerna/lerna/tree/main/libs/commands/run",
        resolve: lerna,
    },
    { name: "deno", commands: ["deno"], docs: "https://docs.deno.com/runtime/reference/cli/task/", resolve: deno },
    {
        name: "composer",
        commands: ["composer"],
        docs: "https://getcomposer.org/doc/articles/scripts.md",
        resolve: composer,
    },
];
