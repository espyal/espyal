// What the graph says about a repository's settings: the environment each job uses, the triggers that can start a run,
// and the repository's own settings. Without a settings document nothing is known, and the graph says so.
import type { Graph } from "../graph.js";
import { nodeId } from "../schema.js";
import type { YamlView } from "../yaml/view.js";
import { eventState, type RepositorySettings } from "./settings.js";

export function applySettings(g: Graph, v: YamlView, s?: RepositorySettings) {
    const synthetic = (type: string, name: string | null, value: string | null, props: Record<string, unknown>) => {
        const id = nodeId(type, name ?? "\0");
        if (!g.nodes.has(id))
            g.addNode({ id, layer: "synthetic", language: "github-actions", type, file: null, name, value, props });
        return id;
    };
    const nodes = [...g.nodes.values()];
    if (s) {
        const id = synthetic("RepositorySettings", s.repository, null, {
            checkedAt: s.checkedAt,
            visibility: s.visibility.value,
            defaultTokenPermissions: s.defaultTokenPermissions.value,
            actionsCanApprovePullRequests: s.actionsCanApprovePullRequests.value,
            forkPullRequestApproval: s.forkPullRequestApproval.value,
            shaPinningRequired: s.shaPinningRequired.value,
            ...(s.defaultBranch?.value && {
                defaultBranch: s.defaultBranch.value.name,
                branchPullRequest: s.defaultBranch.value.pullRequest,
                branchReviews: s.defaultBranch.value.reviews,
                branchChecks: s.defaultBranch.value.checks,
            }),
        });
        g.addEdge("REFERS_TO", nodeId("Repository", "repository"), id);
    }

    for (const w of nodes.filter((n) => n.type === "Workflow"))
        for (const e of g.out(w.id, "HAS_TRIGGER")) {
            const t = g.node(e.to);
            const state = s && t.name !== null ? eventState(s, t.name, w.file!) : undefined;
            if (state) t.props = JSON.stringify({ ...g.props(t.id), ...state });
            if (state?.allowed !== "no") g.addEdge("LIVE_TRIGGER", w.id, t.id, { idx: e.idx ?? undefined });
        }

    for (const j of nodes.filter((n) => n.type === "Job")) {
        const from = g.out(j.id, "DERIVED_FROM")[0]?.to;
        const body = from ? v.deref(g.out(from, "HAS_VALUE")[0]?.to ?? null) : null;
        const entry = v.get(body, "environment");
        if (!entry) continue;
        const text = v.isMap(entry.value) ? v.str(v.get(entry.value, "name")?.value ?? null) : v.str(entry.value);
        const name = text?.includes("${{") ? null : text;
        // GitHub compares the names without case, and creates one it does not know, without protection.
        const known = s?.environments.value;
        const env = known?.find((x) => x.name.toLowerCase() === name?.toLowerCase());
        const value =
            !known || name === null ? "unknown" : env?.reviewers ? "reviewers" : env?.customRules ? "custom" : "none";
        const id = synthetic("DeploymentEnvironment", name?.toLowerCase() ?? null, value, {
            ...(env && { ...env, name: undefined }),
            exists: known && name !== null ? !!env : undefined,
        });
        g.addEdge("USES_ENVIRONMENT", j.id, id);
    }
}
