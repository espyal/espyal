// The action-summary registry and its resolution hierarchy: which model, if any, a `uses:` text selects. A pure
// function of the text: the owner/repo[/path] part is compared case-insensitively and exactly (no prefix, no fork
// owner), the ref exactly against the listed commits, then the verified release tags, then the model's major tag
// (RV1). Anything else of a modelled action is an unsupported version; an action without models has no summary. A
// `# vX` YAML comment is not part of the text and never selects anything.
import { ARTIFACTS } from "./artifacts.js";
import { CACHE } from "./cache.js";
import { CHECKOUT } from "./checkout.js";
import { GITHUB_SCRIPT } from "./github-script.js";
import { RULES } from "./rules.js";
import type { ActionModel, ActionResolution, Match, RuleRef, Source } from "./types.js";

export const MODELS: readonly ActionModel[] = [...GITHUB_SCRIPT, ...CHECKOUT, ...ARTIFACTS, ...CACHE];

const byAction = new Map<string, ActionModel[]>();
for (const m of MODELS) byAction.set(m.action, [...(byAction.get(m.action) ?? []), m]);

/** The registry's models, `action@version`, for the graph's metadata (Meta.actionModels). */
export const ACTION_MODELS = MODELS.map((m) => `${m.action}@${m.version}`).join(", ");

/** The versions of `action` the registry has models for: release tags with their commits, and major tags. */
export function verifiedVersions(action: string): string[] {
    return (byAction.get(action.toLowerCase()) ?? []).flatMap((m) => [
        ...m.revisions.map((r) => `${r.tag} (${r.sha.slice(0, 7)})`),
        ...(m.major ? [m.major] : []),
    ]);
}

export function resolveAction(uses: string): ActionResolution {
    if (uses.startsWith("./")) return { resolution: "native" };
    if (uses.startsWith("docker://")) return { resolution: "opaque", reason: "a container image (no summary)" };
    const m = /^([^/@\s]+\/[^@\s]+)@(\S+)$/.exec(uses);
    if (!m) return { resolution: "opaque", reason: "not an action reference" };
    const action = m[1].toLowerCase();
    const ref = m[2];
    const models = byAction.get(action);
    if (!models) return { resolution: "opaque", reason: "no summary" };
    const pick = (match: Match, test: (x: ActionModel) => boolean) => {
        const model = models.find(test);
        if (!model) return null;
        // A major tag selects a model verified at one commit: which commit the tag named when the job ran is unknown.
        const possible = match === "major" && model.revisions.length > 0;
        return {
            resolution: "summary" as const,
            model,
            version: model.version,
            match,
            certainty: possible ? ("possible" as const) : ("definite" as const),
            mutable: match !== "revision",
            rules: match === "revision" ? ["RV1"] : ["RV1", "NV1"],
        };
    };
    return (
        pick("revision", (x) => x.revisions.some((r) => r.sha === ref)) ??
        pick("tag", (x) => x.tags.includes(ref)) ??
        pick("major", (x) => x.major === ref) ?? {
            resolution: "opaque",
            known: action,
            reason: `unsupported version: ${ref}; verified: ${verifiedVersions(action).join(", ")}`,
        }
    );
}

/** Every rule id a model cites, in citation order. */
export function citedRules(m: ActionModel): RuleRef[] {
    const all = [
        ...m.inputs.flatMap((i) => i.rules),
        ...m.outputs.flatMap((o) => o.rules),
        ...m.transfers.flatMap((t) => t.rules),
        ...m.effects.flatMap((e) => e.rules),
        ...(m.lifecycle.post?.rules ?? []),
        ...(m.embedded ? [...m.embedded.rules, ...m.embedded.result.rules] : []),
        ...m.unknown.flatMap((u) => u.rules),
    ];
    return [...new Set(all)];
}

/** The rules a model cites, with their citations (an unknown id is a registry bug: tests check there are none). */
export const sources = (m: ActionModel): Source[] => citedRules(m).flatMap((id) => RULES.get(id) ?? []);
