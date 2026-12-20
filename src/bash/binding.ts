// YAML-to-Bash boundary binding (Phase 4, Stage 5), after the YAML data flow (which creates each Script's
// EnvironmentEntry nodes) and the shell analysis of the inline scripts:
//   - command text: each Interpolation -> the bash AST node covering its placeholder (when that node's value flows on);
//   - environment: each free read at an inline script's top level (or a function's ImplicitInput bound at a top-level
//     call) <- the RunnerVariable of a documented runner variable, else the Script's EnvironmentEntry of that name;
//     GITHUB_* / RUNNER_* runner variables cannot be overridden through `env:` (the entry is marked ineffective);
//   - execution: Script -[EXECUTES]-> its script ShellProcess.
// Shell files are bound where they are executed (Stage 6), not here.
import type { Graph } from "../graph.js";
import { LANGUAGE } from "./frontend.js";
import { isFixedRunnerVariable, runnerVariable, RUNNER_VARIABLES, type ShellAnalysis } from "./semantics.js";

export function bindScripts(g: Graph, inline: ShellAnalysis[]) {
    for (const n of [...g.nodes.values()]) {
        // Of every command's environment, also one whose script is not parsed (not a JavaScript process's inherited
        // entry: the runner's value is what it reads).
        if (n.type === "EnvironmentEntry" && n.language !== "javascript" && isFixedRunnerVariable(n.name!))
            n.props = JSON.stringify({ ...g.props(n.id), ineffective: true });
        if (n.type !== "Interpolation" || n.language !== LANGUAGE) continue;
        const at = g.out(n.id, "DERIVED_FROM")[0].to;
        if (g.out(at, "FLOWS_TO").length)
            g.addEdge("FLOWS_TO", n.id, at, {
                props: { kind: "interpolate", certainty: "definite", via: "SPLICES", channel: "command-text" },
            });
    }
    for (const a of inline) {
        g.addEdge("EXECUTES", a.owner, a.process);
        // Parsed and analysed: no longer opaque (unsupported or unparsable scripts keep `opaque: true`).
        g.node(a.owner).props = JSON.stringify({ ...g.props(a.owner), opaque: false });
        const entries = new Map(
            g
                .out(a.owner, "DECLARES")
                .filter((e) => g.node(e.to).type === "EnvironmentEntry")
                .map((e) => [e.key!, e.to])
        );
        for (const r of a.free) {
            const sources: [string, string][] = [];
            if (RUNNER_VARIABLES.has(r.name)) {
                const rv = runnerVariable(r.name);
                if (!g.nodes.has(rv.id)) g.addNode(rv);
                sources.push([rv.id, "RUNNER"]);
            }
            const entry = entries.get(r.name);
            if (entry && !isFixedRunnerVariable(r.name)) sources.push([entry, "INHERITS"]);
            for (const [from, via] of sources)
                g.addEdge("FLOWS_TO", from, r.node, {
                    props: {
                        kind: r.kind ?? "value",
                        certainty: sources.length > 1 ? "possible" : (r.certainty ?? "definite"),
                        via,
                        channel: "environment",
                        ...(r.site ? { call: "enter", site: r.site } : {}),
                    },
                });
        }
    }
}
