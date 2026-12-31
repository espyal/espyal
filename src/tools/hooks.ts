// Hook managers: pre-commit (and prek), lefthook, lint-staged.
import { posix } from "node:path";
import { at, code, str, strings, type Cfg } from "./config.js";
import { argv, cat, join, made, quote, replace, UNKNOWN_VALUE, type Src } from "./source.js";
import {
    inDir,
    missing,
    options,
    syntaxError,
    unresolved,
    type Call,
    type Model,
    type Outcome,
    type Step,
    type Target,
} from "./types.js";

const RUNS: Outcome["effects"] = ["runs-configuration"];
const STAGES: Record<string, string> = { commit: "pre-commit", push: "pre-push", "merge-commit": "pre-merge-commit" };
const stageName = (s: string) => STAGES[s] ?? s;

function preCommit(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-c --config --hook-stage --hook-type -t --files --from-ref --to-ref --source --origin --color --remote-branch --local-branch --remote-name --remote-url --commit-msg-filename"
    );
    const sub = o.pos.length ? c.args[o.pos[0]] : "run";
    const install = sub === "install-hooks" || (sub === "install" && o.has("--install-hooks"));
    if (o.has("--version", "-V", "-h", "--help") || !(install || sub === "run" || sub === "hook-impl" || sub === null))
        return null;
    const conf = o.value("-c", "--config");
    if (conf === null)
        return { steps: [unresolved("pre-commit", "configuration path computed at run time")], effects: RUNS };
    const names = [".pre-commit-config.yaml", ...(c.name === "prek" ? [".pre-commit-config.yml"] : [])];
    const file = conf ? inDir(c.cwd, conf) : c.repo.up(c.cwd, names);
    if (!file || !c.repo.has(file)) return { steps: [missing(file ?? inDir(c.cwd, names[0]))], effects: RUNS };
    const tree = c.repo.config(file, "yaml");
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects: RUNS };
    const text = c.repo.text(file)!;
    // Hooks run from the top of the repository.
    const dir = conf ? "." : posix.dirname(file);
    const wantAt = sub === "run" && o.pos.length > 1 ? o.pos[1] : undefined;
    // `--files a b`: the words after the option's first value are files, not a hook.
    const files = c.args.indexOf("--files");
    const want = wantAt === undefined || (files >= 0 && wantAt > files) ? undefined : c.args[wantAt];
    const st = o.value("--hook-stage", "--hook-type", "-t");
    const stage = st === undefined ? "pre-commit" : st && stageName(st);
    const defaults = strings(at(tree, "default_stages")).map((x) => stageName(x.value!));
    const steps: Step[] = [];
    let matched = false;
    for (const [i, repo] of (at(tree, "repos")?.seq ?? []).entries()) {
        const url = str(at(repo, "repo"));
        const rev = str(at(repo, "rev"));
        if (!url || url === "meta" || url === "builtin") continue;
        const local = url === "local";
        for (const [k, h] of (at(repo, "hooks")?.seq ?? []).entries()) {
            const id = str(at(h, "id"));
            if (!id) continue;
            if (want && want !== id && want !== str(at(h, "alias"))) continue;
            matched = true;
            const own = strings(at(h, "stages")).map((x) => stageName(x.value!));
            const stages = own.length ? own : defaults;
            if (!install && stage && stages.length && !stages.includes(stage)) continue;
            const reason =
                want === null
                    ? "hook id computed at run time"
                    : stage === null && stages.length
                      ? "hook stage computed at run time"
                      : null;
            const lang = str(at(h, "language")) ?? "";
            const entry = at(h, "entry");
            const deps = strings(at(h, "additional_dependencies")).map((x) => x.value!);
            const target: Target = {
                type: "Hook",
                file,
                key: `repos.${i}.hooks.${k}`,
                name: id,
                start: h.start,
                end: h.end,
                code: null,
                dialect: "bash",
                dir,
                props: {
                    repository: url,
                    rev: rev ?? undefined,
                    language: lang || undefined,
                    stages: stages.length ? stages : undefined,
                    dependencies: deps.length ? deps : undefined,
                    // Where the revision is written, for a reader that wants to point at it.
                    revAt: at(repo, "rev") ? [at(repo, "rev")!.start, at(repo, "rev")!.end] : undefined,
                },
            };
            if (!local) {
                target.external = {
                    name: `${url}@${rev ?? "?"}`,
                    props: { kind: "hook", repository: url, ref: rev ?? undefined, hook: id },
                };
                target.reason = "the hook is defined in another repository";
            } else if (/^(docker|docker_image|pygrep|fail)$/.test(lang))
                target.reason = `a ${lang} hook runs no command of this repository`;
            else if (entry?.string) {
                const args = strings(at(h, "args")).map((x) => made(quote(x.value!), x.start, x.end));
                const e = argv(code(text, entry));
                // A `script` hook names a file of the repository, without `./`.
                const script = /^(script|unsupported_script)$/.test(lang) && !/^[./'"]/.test(e.text);
                target.code = join([script ? cat(made("./"), e) : e, ...args], " ");
            }
            // Installing sets up environments: only another repository's code, or packages, come in; no entry runs.
            if (install && local && !deps.length) continue;
            steps.push({
                target,
                ...(reason ? { resolution: "possible", reason } : {}),
                ...(install ? { install: true } : {}),
            });
        }
    }
    if (want && !matched) steps.push(unresolved(want, `no hook "${want}" in ${file}`, file));
    return { configs: [file], steps, effects: install ? ["installs", "network", ...RUNS!] : RUNS };
}

const EXT = [".yml", ".yaml", ".json", ".jsonc", ".toml"];
const LEFTHOOK = ["lefthook", ".lefthook", ".config/lefthook"].flatMap((n) => EXT.map((e) => n + e));
function lefthook(c: Call): Outcome | null {
    const o = options(c.args, "--job --command --commands --jobs --tag --file --files --exclude");
    if (c.args[o.pos[0]] !== "run") return null;
    const hook = c.args[o.pos[1]];
    if (hook === undefined) return null;
    const file = c.repo.up(c.cwd, LEFTHOOK);
    if (!file) return { steps: [missing(inDir(c.cwd, "lefthook.yml"))], effects: RUNS };
    const tree = c.repo.config(file);
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects: RUNS };
    const root = file.replace(/(^|\/)\.config\/[^/]+$/, "$1x");
    const dir = posix.dirname(root);
    const text = c.repo.text(file)!;
    const steps: Step[] = [];
    const picked = o.all("--job", "--jobs", "--command", "--commands").flatMap((x) => x.value?.split(",") ?? [null]);
    const add = (h: string, name: string, key: string, d: Cfg, at0: string, possible?: string) => {
        if (picked.length && !picked.includes(null) && !picked.includes(name)) return;
        const run = at(d, "run");
        const script = str(at(d, "script"));
        const sub = str(at(d, "root"));
        const by = str(at(d, "runner"));
        const src: Src | null = run?.string
            ? replace(code(text, run), /\{[\w@*-]+\}/g, () => UNKNOWN_VALUE)
            : script
              ? made(
                    `${by ? `${by} ` : "./"}.lefthook/${h}/${script}`,
                    ...(at(d, "script")?.key ?? d.key ?? [d.start, d.end])
                )
              : null;
        const skip = d.map?.has("skip") || d.map?.has("only");
        steps.push({
            target: {
                type: "Hook",
                file,
                key: `${h}.${key}`,
                name,
                start: d.key?.[0] ?? d.start,
                end: d.end,
                code: src,
                dialect: "posix",
                dir: (sub ?? at0) ? inDir(dir, sub ?? at0) : dir,
            },
            ...(possible
                ? { resolution: "possible", reason: possible }
                : skip
                  ? { resolution: "conditional", reason: "skip / only of the hook" }
                  : {}),
        });
    };
    const jobs = (h: string, list: Cfg | undefined, key: string, root: string, possible?: string) => {
        for (const [i, j] of (list?.seq ?? []).entries()) {
            const inner = at(j, "group", "jobs");
            const k = `${key}.${i}`;
            if (inner) jobs(h, inner, k, str(at(j, "root")) ?? root, possible);
            else add(h, str(at(j, "name")) ?? str(at(j, "run")) ?? str(at(j, "script")) ?? k, k, j, root, possible);
        }
    };
    const all = [...(tree.map ?? [])].filter(([, d]) => ["jobs", "commands", "scripts"].some((k) => at(d, k)));
    const hooks = hook === null ? all : all.filter(([n]) => n === hook);
    for (const [h, d] of hooks) {
        const possible = hook === null ? "hook name computed at run time" : undefined;
        for (const [n, x] of at(d, "commands")?.map ?? []) add(h, n, `commands.${n}`, x, "", possible);
        for (const [n, x] of at(d, "scripts")?.map ?? [])
            add(
                h,
                n,
                `scripts.${n}`,
                {
                    ...x,
                    map: new Map([
                        ...(x.map ?? []),
                        ["script", { start: x.start, end: x.end, value: n, string: true, key: x.key }],
                    ]),
                },
                "",
                possible
            );
        jobs(h, at(d, "jobs"), "jobs", "", possible);
    }
    if (!hooks.length) steps.push(unresolved(hook ?? "lefthook", `no hook "${hook}" in ${file}`, file));
    return { configs: [file], steps, effects: RUNS };
}

function lintStaged(c: Call): Outcome | null {
    const o = options(c.args, "-c --config --cwd --diff --diff-filter -p --concurrent --max-arg-length");
    if (o.has("--version", "-h", "--help")) return null;
    const conf = o.value("-c", "--config");
    const cwd = o.value("--cwd");
    const dir = cwd ? inDir(c.cwd, cwd) : cwd === null ? "?" : c.cwd;
    const DATA = [".lintstagedrc", ".lintstagedrc.json", ".lintstagedrc.yaml", ".lintstagedrc.yml"];
    const own = conf ? inDir(c.cwd, conf) : c.repo.up(dir, DATA);
    const pkg = own ? null : c.repo.up(dir, ["package.json"]);
    const inPackage = at(pkg ? c.repo.config(pkg) : null, "lint-staged");
    const file = own ?? (inPackage ? pkg : null);
    if (!file || !c.repo.has(file)) {
        const js = c.repo.up(dir, [
            "lint-staged.config.js",
            "lint-staged.config.mjs",
            "lint-staged.config.cjs",
            "lint-staged.config.ts",
            ".lintstagedrc.js",
            ".lintstagedrc.mjs",
            ".lintstagedrc.cjs",
        ]);
        return {
            configs: js ? [js] : [],
            steps: [
                js
                    ? unresolved("lint-staged", "the configuration is JavaScript code", js)
                    : missing(file ?? inDir(dir, ".lintstagedrc")),
            ],
            effects: RUNS,
        };
    }
    const tree = own ? (c.repo.config(file, /json$/.test(file) ? "json" : "yaml") ?? null) : inPackage!;
    if (!tree?.map) return { configs: [file], steps: [syntaxError(file)], effects: RUNS };
    const text = c.repo.text(file)!;
    const steps = [...tree.map].map(([glob, d]): Step => ({
        target: {
            type: "Hook",
            file,
            key: `lint-staged.${glob}`,
            name: glob,
            start: d.key?.[0] ?? d.start,
            end: d.end,
            // The staged files are added to every command.
            code: join(
                strings(d).map((x) =>
                    cat(
                        argv(code(text, x)),
                        made(" "),
                        replace(made("{}"), /\{\}/g, () => UNKNOWN_VALUE)
                    )
                ),
                "\n"
            ),
            dialect: "bash",
            dir: posix.dirname(file),
        },
        resolution: "conditional",
        reason: `files matching ${glob} are staged`,
    }));
    return { configs: [file], steps, effects: RUNS };
}

export const HOOK_MODELS: Model[] = [
    {
        name: "pre-commit",
        commands: ["pre-commit", "pre_commit", "prek"],
        docs: "https://pre-commit.com/#pre-commit-run",
        resolve: preCommit,
    },
    { name: "lefthook", commands: ["lefthook"], docs: "https://lefthook.dev/usage/commands/run/", resolve: lefthook },
    {
        name: "lint-staged",
        commands: ["lint-staged"],
        docs: "https://github.com/lint-staged/lint-staged#configuration",
        resolve: lintStaged,
    },
];
