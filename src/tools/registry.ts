// The command models, by command name: the one list of development tools Espyal knows. To add a tool, write a model with
// the page it is documented on and add it here.
import { posix } from "node:path";
import { CONTAINER_MODELS } from "./containers.js";
import { HOOK_MODELS } from "./hooks.js";
import { JS_MODELS } from "./js.js";
import { MAKE_MODELS } from "./make.js";
import { BUNDLE_EXEC, isOpaqueConfig, OPAQUE_MODELS, WRAPPER_MODELS } from "./opaque.js";
import { PYTHON_MODELS } from "./python.js";
import { RELEASE_MODELS } from "./release.js";
import { TASK_MODELS } from "./tasks.js";
import type { Call, Effect, Model, Outcome } from "./types.js";

export const COMMAND_MODELS: readonly Model[] = [
    ...JS_MODELS,
    ...MAKE_MODELS,
    ...TASK_MODELS,
    ...PYTHON_MODELS,
    ...HOOK_MODELS,
    ...CONTAINER_MODELS,
    ...RELEASE_MODELS,
    BUNDLE_EXEC,
    ...WRAPPER_MODELS,
    ...OPAQUE_MODELS,
];
const byCommand = new Map<string, Model[]>();
for (const m of COMMAND_MODELS) for (const n of m.commands) byCommand.set(n, [...(byCommand.get(n) ?? []), m]);

/** What the command line runs because of the repository's configuration, by the first model that knows it. */
export function resolveCommand(c: Call): { model: Model; outcome: Outcome } | null {
    const name = posix.basename(c.name);
    for (const model of byCommand.get(name) ?? []) {
        const outcome = model.resolve({ ...c, name });
        if (outcome) return { model, outcome };
    }
    return null;
}
/** Tools that are run as Python modules too (`python -m pytest`). */
export const isPythonTool = (module: string) =>
    [...PYTHON_MODELS, ...HOOK_MODELS, ...OPAQUE_MODELS].some((m) => m.commands.includes(module));

/** Effects of commands that need no configuration. */
const EFFECTS: [name: string, args: RegExp, effects: Effect[]][] = [
    ["curl", /^/, ["network"]],
    ["wget", /^/, ["network"]],
    ["git", /^push\b/, ["writes-repository", "network"]],
    ["gh", /^release (create|upload|edit|delete)\b/, ["writes-release", "network"]],
    ["gh", /^pr (merge|create|edit|close)\b/, ["writes-repository", "network"]],
    ["twine", /^upload\b/, ["publishes", "network"]],
    ["cargo", /^publish\b/, ["publishes", "network"]],
    ["gem", /^push\b/, ["publishes", "network"]],
    ["flit", /^publish\b/, ["publishes", "network"]],
    ["skopeo", /^copy\b/, ["publishes", "network"]],
    ["crane", /^(push|copy)\b/, ["publishes", "network"]],
];
export const effectsOf = (name: string, args: (string | null)[]): Effect[] => {
    const line = args.map((a) => a ?? "?").join(" ");
    return EFFECTS.filter(([n, re]) => n === name && re.test(line)).flatMap(([, , e]) => e);
};

/** Files a model reads or looks for: what a snapshot that holds only some of a repository's files must include. */
export const isCommandConfig = (path: string): boolean => {
    const name = posix.basename(path);
    return (
        isOpaqueConfig(name) ||
        /^(package|composer|project|nx|turbo|lerna|deno|wrangler|devcontainer|\.devcontainer|docker-bake)\.jsonc?$/.test(
            name
        ) ||
        /^(GNUmakefile|[Mm]akefile|.*\.mk|\.?[Jj]ustfile|JUSTFILE|.*\.just|Pipfile|Dockerfile|.*\.[Dd]ockerfile|Dockerfile\..*)$/.test(
            name
        ) ||
        /^(tox\.ini|setup\.cfg|(tox|hatch|poe_tasks|pyproject|\.?mise|\.?wrangler|\.release-it)\.toml)$/.test(name) ||
        /^\.?(lefthook|goreleaser|pre-commit-config|releaserc|release-it|lintstagedrc)(\.(ya?ml|jsonc?|toml))?$/.test(
            name
        ) ||
        /^([Tt]askfile(\.dist)?|(docker-)?compose.*|pnpm-workspace|\.yarnrc)\.ya?ml$/.test(name) ||
        /(^|\/)(\.?mise|\.config\/mise)\/(config\.toml|tasks\/.+)$|(^|\/)\.?mise-tasks\/.+$|(^|\/)\.lefthook\/.+$/.test(
            path
        )
    );
};
