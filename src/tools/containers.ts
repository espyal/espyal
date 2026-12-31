// Container builds: the RUN instructions of a Dockerfile, reached by docker build, docker compose, buildx bake. They run
// in the image: none of the runner's files, and only build arguments of its environment.
import { posix } from "node:path";
import { at, str, strings, type Cfg } from "./config.js";
import { made, quote, replace, separate, slice, trim, verbatim, type Src } from "./source.js";
import {
    inDir,
    missing,
    options,
    syntaxError,
    unresolved,
    type Call,
    type Input,
    type Model,
    type Outcome,
    type Repo,
    type Step,
} from "./types.js";

const RUNS: Outcome["effects"] = ["runs-configuration"];

/** The RUN instructions of a Dockerfile, each in a shell of its own, and the names its ARG instructions declare. */
function dockerfile(repo: Repo, file: string) {
    const text = repo.text(file)!;
    const runs: Src[] = [];
    const args = new Set<string>();
    let bash = false;
    let exec = false;
    const all = text.split("\n");
    let start = 0;
    const starts = all.map((l) => ((start += l.length + 1), start - l.length - 1));
    for (let i = 0; i < all.length; i++) {
        const m = /^\s*(RUN|ARG|SHELL|ONBUILD\s+RUN)\s+/i.exec(all[i]);
        const first = i;
        // Continuation lines; comment lines between them are dropped (as the Dockerfile parser does).
        while (/\\\s*$/.test(all[i]) && i + 1 < all.length) {
            i++;
            while (/^\s*#/.test(all[i]) && i + 1 < all.length) i++;
        }
        if (!m) continue;
        const end = starts[i] + all[i].trimEnd().length;
        let src = verbatim(text, starts[first] + m[0].length, end);
        src = replace(src, /^[ \t]*#.*\n/gm, () => " ");
        if (/^ARG/i.test(m[1])) {
            for (const a of src.text.matchAll(/(?:^|\s)(\w+)(?==|\s|$)/g)) args.add(a[1]);
            continue;
        }
        if (/^SHELL/i.test(m[1])) {
            bash = /bash/.test(src.text);
            continue;
        }
        const flags = /^(?:--[\w-]+(?:=\S+)?\s+)+/.exec(src.text);
        if (flags) src = slice(src, flags[0].length);
        const doc = /^<<-?\s*(['"]?)(\w+)\1\s*$/.exec(src.text);
        if (doc) {
            // `RUN <<EOF`: the lines up to the delimiter are the script.
            const from = i + 1;
            while (i + 1 < all.length && all[i + 1].trim() !== doc[2]) i++;
            runs.push(verbatim(text, starts[from] ?? end, starts[i] + all[i].length));
            i++;
            continue;
        }
        if (/^\[/.test(src.text)) {
            try {
                const words = JSON.parse(src.text) as string[];
                runs.push(made(words.map(quote).join(" "), src.at[0], end));
            } catch {
                exec = true;
            }
            continue;
        }
        runs.push(trim(src));
    }
    return { code: runs.length ? separate(runs) : null, args, bash, problem: exec };
}

type Build = { file: string; name?: string; inputs?: Input[]; env?: string[]; more?: Partial<Step> };
function build(repo: Repo, b: Build): Step {
    if (!repo.has(b.file)) return missing(b.file);
    const d = dockerfile(repo, b.file);
    const text = repo.text(b.file)!;
    const nl = text.indexOf("\n");
    return {
        target: {
            type: "BuildTarget",
            file: b.file,
            key: "image",
            name: b.name ?? posix.basename(b.file),
            start: 0,
            end: nl < 0 ? text.length : nl,
            code: d.code,
            dialect: d.bash ? "bash" : "posix",
            dir: "?", // a directory of the image
        },
        inputs: (b.inputs ?? []).filter((x) => d.args.has(x.name)),
        isolated: (b.env ?? []).filter((x) => d.args.has(x)),
        ...b.more,
    };
}
const REMOTE = /^(\w+:\/\/|git@|-$)/;
const BUILD =
    "-f --file -t --tag --build-arg --target --platform --cache-from --cache-to --secret --ssh --label --network --output -o --progress --add-host --iidfile --metadata-file --build-context --builder --shm-size --ulimit --memory -m --cpus --cgroup-parent --attest --annotation --allow --call --isolation --squash --no-cache-filter --cpu-shares -c --cpuset-cpus --security-opt --provenance --sbom --policy --retry --jobs --authfile --creds --format --volume -v";

function dockerBuild(c: Call, from: number): Outcome | null {
    const o = options(c.args, BUILD, false, from);
    if (o.has("--help")) return null;
    const context = o.pos.length ? c.args[o.pos[0]] : undefined;
    if (context === undefined) return null;
    const f = o.value("-f", "--file");
    const effects: Outcome["effects"] = [
        "runs-configuration",
        ...(o.has("--push") ? (["publishes", "network"] as const) : []),
    ];
    if (f === null || (context === null && f === undefined))
        return { steps: [unresolved("Dockerfile", "path computed at run time")], effects };
    if (f === "-" || context === "-") return { steps: [unresolved("Dockerfile", "read from standard input")], effects };
    if (context !== null && REMOTE.test(context))
        return { steps: [unresolved(context, "the build context is remote")], effects };
    const file = f ? inDir(c.cwd, f) : inDir(inDir(c.cwd, context!), "Dockerfile");
    const inputs: Input[] = [];
    const env: string[] = [];
    for (const a of o.all("--build-arg")) {
        const name = /^(\w+)(=)?/.exec(c.args[a.arg]?.replace(/^--build-arg=/, "") ?? "");
        if (!name) continue;
        if (name[2]) inputs.push({ name: name[1], arg: a.arg });
        else env.push(name[1]);
    }
    return { configs: c.repo.has(file) ? [file] : [], steps: [build(c.repo, { file, inputs, env })], effects };
}

const COMPOSE = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];
/** The images the services of a compose file build. */
function services(c: Call, file: string, only: (string | null)[], more: Partial<Step> = {}): Step[] {
    const tree = c.repo.config(file, "yaml");
    if (!tree) return [c.repo.has(file) ? syntaxError(file) : missing(file)];
    return [...(at(tree, "services")?.map ?? [])].flatMap(([name, s]): Step[] => {
        const b = at(s, "build");
        if (!b || (only.length && !only.includes(null) && !only.includes(name))) return [];
        const context = str(b.map ? at(b, "context") : b) ?? ".";
        if (REMOTE.test(context) || context.includes("$"))
            return [unresolved(name, "the build context is remote or computed", file)];
        if (at(b, "dockerfile_inline")) return [unresolved(name, "an inline Dockerfile is not read", file)];
        const df = str(at(b, "dockerfile")) ?? "Dockerfile";
        const args = at(b, "args");
        // `args: [TAG]` / `TAG:` without a value: the caller's environment.
        const env = args?.map
            ? [...args.map].filter(([, v]) => v.value == null || v.value.includes("$")).map(([k]) => k)
            : strings(args)
                  .map((x) => x.value!)
                  .filter((x) => !x.includes("="));
        return [build(c.repo, { file: inDir(inDir(posix.dirname(file), context), df), name, env, more })];
    });
}
function compose(c: Call, from = 0): Outcome | null {
    const o = options(
        c.args,
        "-f --file -p --project-name --profile --env-file --project-directory --parallel --progress --ansi",
        true,
        from
    );
    const sub = c.args[o.pos[0]];
    if (!sub || !["build", "up", "run", "create"].includes(sub)) return null;
    const p = options(
        c.args,
        "--build-arg --scale -t --timeout --exit-code-from --pull --progress --ssh --wait-timeout --attach --no-attach -e --env -v --volume -u --user -w --workdir --name --entrypoint",
        sub === "run",
        o.pos[0] + 1
    );
    const given = o.all("-f", "--file");
    const files = given.length
        ? given.map((x) => (x.value === null ? null : inDir(c.cwd, x.value)))
        : [c.repo.up(c.cwd, COMPOSE) ?? inDir(c.cwd, COMPOSE[0])];
    const only = p.pos.map((i) => c.args[i]);
    const certain = sub === "build" || p.has("--build");
    const steps = files.flatMap((f): Step[] =>
        f === null
            ? [unresolved("compose file", "path computed at run time")]
            : services(
                  c,
                  f,
                  only,
                  certain ? {} : { resolution: "conditional", reason: "built when the image does not exist" }
              )
    );
    return { configs: files.filter((f): f is string => !!f && c.repo.has(f)), steps, effects: RUNS };
}
function bake(c: Call, from: number): Outcome {
    const o = options(c.args, "-f --file --set --metadata-file --progress --builder --allow --var --list", false, from);
    const names = o.all("-f", "--file").map((x) => x.value);
    const found = names.length
        ? names.map((x) => x && inDir(c.cwd, x))
        : [c.repo.first(c.cwd, [...COMPOSE, "docker-bake.json", "docker-bake.hcl"])];
    const effects: Outcome["effects"] = [
        "runs-configuration",
        ...(o.has("--push") ? (["publishes", "network"] as const) : []),
    ];
    const steps = found.flatMap((f): Step[] => {
        if (!f)
            return [
                names.length
                    ? unresolved("bake file", "path computed at run time")
                    : missing(inDir(c.cwd, "docker-bake.hcl")),
            ];
        if (!c.repo.has(f)) return [missing(f)];
        if (/\.hcl$/.test(f)) return [unresolved(posix.basename(f), "HCL is not read", f)];
        if (/\.ya?ml$/.test(f)) return services(c, f, []);
        const tree = c.repo.config(f);
        if (!tree) return [syntaxError(f)];
        return [...(at(tree, "target")?.map ?? [])].map(([name, t]: [string, Cfg]) =>
            build(c.repo, {
                file: inDir(inDir(c.cwd, str(at(t, "context")) ?? "."), str(at(t, "dockerfile")) ?? "Dockerfile"),
                name,
                more: { resolution: "conditional", reason: "the target is selected on the command line or by a group" },
            })
        );
    });
    return { configs: found.filter((f): f is string => !!f && c.repo.has(f)), steps, effects };
}
function docker(c: Call): Outcome | null {
    const o = options(c.args, "--config -c --context -H --host -l --log-level", true);
    const i = o.pos[0];
    const sub = c.args[i];
    if (sub === "compose") return compose(c, i + 1);
    if (sub === "build") return dockerBuild(c, i + 1);
    if (sub === "push") return { effects: ["publishes", "network"] };
    if (sub !== "buildx" && sub !== "image" && sub !== "builder") return null;
    const next = c.args[i + 1];
    if (next === "build" || next === "b") return dockerBuild(c, i + 2);
    if (next === "push") return { effects: ["publishes", "network"] };
    return next === "bake" || next === "f" ? bake(c, i + 2) : null;
}

export const CONTAINER_MODELS: Model[] = [
    {
        name: "docker",
        commands: ["docker", "podman"],
        docs: "https://docs.docker.com/reference/dockerfile/#run",
        resolve: docker,
    },
    {
        name: "buildah",
        commands: ["buildah"],
        docs: "https://github.com/containers/buildah/blob/main/docs/buildah-build.1.md",
        resolve: (c) =>
            ["build", "bud", "build-using-dockerfile"].includes(c.args[0] ?? "") ? dockerBuild(c, 1) : null,
    },
    {
        name: "docker-compose",
        commands: ["docker-compose", "podman-compose"],
        docs: "https://docs.docker.com/reference/compose-file/build/",
        resolve: (c) => compose(c),
    },
];
