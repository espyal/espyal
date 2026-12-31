// Release and deployment tools whose configuration names commands: goreleaser, semantic-release, release-it, wrangler,
// the dev container CLI.
import { posix } from "node:path";
import { at, code, str, strings, type Cfg } from "./config.js";
import { argv, join, made, quote, replace, separate, UNKNOWN_VALUE, type Src } from "./source.js";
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
const target = (file: string, key: string, c: Cfg, src: Src, dir: string, more: Partial<Target> = {}): Target => ({
    type: "BuildTarget",
    file,
    key,
    name: key,
    start: c.key?.[0] ?? c.start,
    end: c.end,
    code: src,
    dialect: "posix",
    dir,
    ...more,
});

function goreleaser(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-f --config -p --parallelism --timeout --id --release-notes --release-header --release-footer --skip -o --output"
    );
    const sub = c.args[o.pos[0]];
    if (!sub || !["release", "r", "build", "b"].includes(sub)) return null;
    const conf = o.value("-f", "--config");
    const NAMES = [
        ".config/goreleaser.yml",
        ".config/goreleaser.yaml",
        ".goreleaser.yml",
        ".goreleaser.yaml",
        "goreleaser.yml",
        "goreleaser.yaml",
    ];
    const file = conf ? inDir(c.cwd, conf) : conf === null ? null : c.repo.first(c.cwd, NAMES);
    const release = sub[0] === "r" && !o.has("--snapshot");
    const effects: Outcome["effects"] = [
        "runs-configuration",
        ...(release ? (["publishes", "writes-release", "network"] as const) : []),
    ];
    if (!file || !c.repo.has(file)) return { steps: [missing(file ?? inDir(c.cwd, ".goreleaser.yaml"))], effects };
    const tree = c.repo.config(file, "yaml");
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects };
    const text = c.repo.text(file)!;
    const steps: Step[] = [];
    // Hooks are command lines split into words, without a shell; `{{ .Env.NAME }}` is the environment.
    const hook = (key: string, h: Cfg | undefined) => {
        for (const [i, x] of (h?.seq ?? (h ? [h] : [])).entries()) {
            const cmd = x.map ? at(x, "cmd") : x;
            if (!cmd?.string) continue;
            const src = replace(code(text, cmd), /\{\{((?:[^}]|\}(?!\}))*)\}\}/g, (m) => {
                const env = /^\s*\.Env\.(\w+)\s*$/.exec(m[1]);
                return env ? { name: env[1], from: "env" } : UNKNOWN_VALUE;
            });
            const dir = str(at(x, "dir"));
            steps.push({
                target: target(
                    file,
                    `${key}.${i}`,
                    x,
                    argv(src),
                    dir ? (dir.includes("{{") ? "?" : inDir(c.cwd, dir)) : c.cwd
                ),
            });
        }
    };
    hook("before.hooks", at(tree, "before", "hooks"));
    for (const [i, b] of (at(tree, "builds")?.seq ?? []).entries()) {
        hook(`builds.${i}.hooks.pre`, at(b, "hooks", "pre"));
        hook(`builds.${i}.hooks.post`, at(b, "hooks", "post"));
    }
    hook("after.hooks", at(tree, "after", "hooks"));
    return { configs: [file], steps, effects };
}

/** `${…}` templates of semantic-release and release-it: values of the release, not of the shell. */
const template = (s: Src) => replace(s, /\$\{[^}]*\}|<%[^%]*%>/g, () => UNKNOWN_VALUE);

function semanticRelease(c: Call): Outcome | null {
    const o = options(c.args, "-b --branches -r --repository-url -t --tag-format -p --plugins -e --extends");
    if (o.has("-h", "--help", "-v", "--version")) return null;
    const effects: Outcome["effects"] = [
        "runs-configuration",
        ...(o.has("-d", "--dry-run") ? [] : (["publishes", "writes-release", "writes-repository", "network"] as const)),
    ];
    const data = c.repo.first(c.cwd, [".releaserc", ".releaserc.json", ".releaserc.yaml", ".releaserc.yml"]);
    const pkg = c.repo.first(c.cwd, ["package.json"]);
    const inPackage = !data && pkg ? at(c.repo.config(pkg), "release") : undefined;
    const file = data ?? (inPackage ? pkg : null);
    if (!file) {
        const js = c.repo.first(c.cwd, [
            "release.config.js",
            "release.config.cjs",
            "release.config.mjs",
            "release.config.ts",
            ".releaserc.js",
            ".releaserc.cjs",
        ]);
        return js
            ? {
                  configs: [js],
                  steps: [unresolved("semantic-release", "the configuration is JavaScript code", js)],
                  effects,
              }
            : { effects };
    }
    const tree = inPackage ?? c.repo.config(file, /json$/.test(file) ? "json" : "yaml");
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects };
    const text = c.repo.text(file)!;
    const STAGES = [
        "verifyConditions",
        "analyzeCommits",
        "verifyRelease",
        "generateNotes",
        "prepare",
        "publish",
        "addChannel",
        "success",
        "fail",
    ];
    const steps = (at(tree, "plugins")?.seq ?? []).flatMap((p, i): Step[] => {
        const opts = p.seq?.[1];
        if (str(p.seq?.[0]) !== "@semantic-release/exec" || !opts) return [];
        const cwd = str(at(opts, "execCwd"));
        return STAGES.flatMap((s): Step[] => {
            const cmd = at(opts, `${s}Cmd`);
            if (!cmd?.string) return [];
            const t = target(
                file,
                `plugins.${i}.${s}Cmd`,
                cmd,
                template(code(text, cmd)),
                cwd ? inDir(c.cwd, cwd) : c.cwd,
                { name: `${s}Cmd` }
            );
            return [
                {
                    target: t,
                    ...(s === "fail" ? { resolution: "conditional", reason: "runs when the release fails" } : {}),
                },
            ];
        });
    });
    return { configs: [file], steps, effects };
}

function releaseIt(c: Call): Outcome | null {
    const o = options(c.args, "-c --config -i --increment --preRelease");
    if (o.has("-h", "--help", "-v", "--version", "--release-version", "--changelog")) return null;
    const effects: Outcome["effects"] = [
        "runs-configuration",
        ...(o.has("-d", "--dry-run") ? [] : (["publishes", "writes-release", "writes-repository", "network"] as const)),
    ];
    const conf = o.value("-c", "--config");
    const own = conf
        ? inDir(c.cwd, conf)
        : c.repo.first(c.cwd, [".release-it.json", ".release-it.yaml", ".release-it.yml", ".release-it.toml"]);
    const pkg = c.repo.first(c.cwd, ["package.json"]);
    const inPackage = !own && pkg ? at(c.repo.config(pkg), "release-it") : undefined;
    const file = own ?? (inPackage ? pkg : null);
    if (!file) return { effects };
    if (!c.repo.has(file)) return { steps: [missing(file)], effects };
    const tree = inPackage ?? c.repo.config(file);
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects };
    const text = c.repo.text(file)!;
    const steps = [...(at(tree, "hooks")?.map ?? [])].map(([k, v]): Step => ({
        target: target(file, `hooks.${k}`, v, separate(strings(v).map((x) => template(code(text, x)))), c.cwd, {
            name: k,
        }),
    }));
    return { configs: [file], steps, effects };
}

function wrangler(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-c --config --cwd -e --env --name --compatibility-date --var --define --alias --outdir --assets --tag --message --env-file"
    );
    const [a, b] = o.pos.map((i) => c.args[i]);
    if (!["deploy", "publish", "dev", "types"].includes(a ?? "") && !(a === "versions" && b === "upload")) return null;
    const effects: Outcome["effects"] = [
        "runs-configuration",
        ...(a === "dev" || a === "types" ? [] : (["publishes", "network"] as const)),
    ];
    const cwd = o.value("--cwd");
    const conf = o.value("-c", "--config");
    const dir = cwd ? inDir(c.cwd, cwd) : c.cwd;
    const file = conf ? inDir(dir, conf) : c.repo.up(dir, ["wrangler.json", "wrangler.jsonc", "wrangler.toml"]);
    if (!file || !c.repo.has(file)) return { steps: conf ? [missing(file!)] : [], effects };
    const tree = c.repo.config(file);
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects };
    const cmd = at(tree, "build", "command");
    const sub = str(at(tree, "build", "cwd"));
    return {
        configs: [file],
        steps: cmd?.string
            ? [
                  {
                      target: target(
                          file,
                          "build.command",
                          cmd,
                          code(c.repo.text(file)!, cmd),
                          sub ? inDir(posix.dirname(file), sub) : posix.dirname(file)
                      ),
                  },
              ]
            : [],
        effects,
    };
}

const LIFECYCLE = [
    "initializeCommand",
    "onCreateCommand",
    "updateContentCommand",
    "postCreateCommand",
    "postStartCommand",
    "postAttachCommand",
];
function devcontainer(c: Call): Outcome | null {
    const o = options(
        c.args,
        "--workspace-folder --config --image-name --cache-from --platform --remote-env --id-label --override-config --additional-features --log-level --docker-path"
    );
    const sub = c.args[o.pos[0]];
    if (!sub || !["up", "build", "run-user-commands", "set-up"].includes(sub)) return null;
    const ws = o.value("--workspace-folder");
    const dir = ws === undefined ? c.cwd : ws === null ? "?" : inDir(c.cwd, ws);
    const conf = o.value("--config");
    const file = conf
        ? inDir(c.cwd, conf)
        : c.repo.first(dir, [".devcontainer/devcontainer.json", ".devcontainer.json"]);
    if (!file || !c.repo.has(file))
        return { steps: [missing(file ?? inDir(dir, ".devcontainer/devcontainer.json"))], effects: RUNS };
    const tree = c.repo.config(file, "json");
    if (!tree) return { configs: [file], steps: [syntaxError(file)], effects: RUNS };
    const text = c.repo.text(file)!;
    const steps = (sub === "build" ? [] : LIFECYCLE).flatMap((k): Step[] => {
        const v = at(tree, k);
        if (!v) return [];
        // A string runs in a shell, a list is one command's words, a mapping holds several of either.
        const one = (x: Cfg): Src[] =>
            x.string
                ? [code(text, x)]
                : x.seq
                  ? [
                        join(
                            strings(x).map((w) => made(quote(w.value!), w.start, w.end)),
                            " "
                        ),
                    ]
                  : [...(x.map?.values() ?? [])].flatMap(one);
        const src = one(v);
        if (!src.length) return [];
        const host = k === "initializeCommand";
        return [{ target: target(file, k, v, separate(src), host ? dir : "?"), ...(host ? {} : { isolated: [] }) }];
    });
    return { configs: [file], steps, effects: RUNS };
}

export const RELEASE_MODELS: Model[] = [
    {
        name: "goreleaser",
        commands: ["goreleaser"],
        docs: "https://goreleaser.com/customization/general/hooks/",
        resolve: goreleaser,
    },
    {
        name: "semantic-release",
        commands: ["semantic-release"],
        docs: "https://github.com/semantic-release/exec#usage",
        resolve: semanticRelease,
    },
    {
        name: "release-it",
        commands: ["release-it"],
        docs: "https://github.com/release-it/release-it/blob/main/docs/configuration.md",
        resolve: releaseIt,
    },
    {
        name: "wrangler",
        commands: ["wrangler"],
        docs: "https://developers.cloudflare.com/workers/wrangler/custom-builds/",
        resolve: wrangler,
    },
    {
        name: "devcontainer",
        commands: ["devcontainer"],
        docs: "https://containers.dev/implementors/json_reference/#lifecycle-scripts",
        resolve: devcontainer,
    },
];
