// JavaScript -> runner interface (src/gha/runner/interface.ts), Phase 6 Stage 7: the file operations of every module a
// process loads (node-models.ts JsFileOperation records) and the environment a JavaScript action's process reads, once
// per invocation chain of its entry module:
//   - a Bash command that runs it (`node f.js`, a node-shebang file: the CALLS_SCRIPT edges Stage 5 binds), in every
//     invocation chain of that command (src/bash/runner-adapter.ts `at`), ordered at the command's position among the
//     step's Bash operations, paths relative to the command's working directory (J11);
//   - a step that calls a local JavaScript action (Action -[EXECUTES {key: main | post}]-> Module, binding.ts): the
//     calling Step is the site (for a composite action's inner step, that inner step), the working directory
//     GITHUB_WORKSPACE (J3: NodeScriptActionHandler.cs 120-125), post operations at job end (`stage: "post"`, J1).
// A module nothing runs gets no operations (no runner context). Interprets nothing about the runner itself.
import { posix } from "node:path";
import type { Keyed, ShellSite } from "../bash/runner-adapter.js";
import type { Graph } from "../graph.js";
import type { EnvRead, ExecContext, PathRef } from "../gha/runner/interface.js";
import type { JsAnalysis } from "./dataflow.js";
import { importClosures, type JsFileOperation, type JsPathRef } from "./node-models.js";
import { resultContent } from "./github-script.js";

const LAST = Number.MAX_SAFE_INTEGER;

export function jsRunnerOperations(
    g: Graph,
    js: JsAnalysis,
    operations: ReadonlyMap<string, JsFileOperation[]>,
    at: (command: string) => ShellSite[]
): { ops: Keyed[]; reads: EnvRead[] } {
    const closures = importClosures(js);
    const fileOf = new Map(js.modules.map((m) => [m.module, m.file]));
    const ops: Keyed[] = [];
    const reads: EnvRead[] = [];

    /** A module's path joined with the directory its process runs in (only `cwd`-relative paths depend on it). */
    const resolve = (p: JsPathRef, dir: string): PathRef => {
        if (p.relativeTo !== "cwd") return { base: p.base, text: p.text, reason: p.reason };
        if (dir === "?") return { base: "unknown", text: null, reason: "working directory unknown" };
        const text = posix.join(dir, p.text!);
        if (text.startsWith("/")) return { base: "absolute", text };
        return text === ".." || text.startsWith("../")
            ? { base: "unknown", text: null, reason: "path leaves the workspace directory" }
            : { base: "workspace", text };
    };
    /** The operations of a process started at `entry`: the entry module's in its order, then each imported module's in
     * its order (their top-level code runs at import, before or during the entry's: position unknown, last). */
    const emit = (
        entry: string,
        inv: { context: ExecContext; sites: string[]; dir: string; conditional: boolean; key: number[] }
    ) => {
        for (const [i, file] of (closures.get(entry) ?? []).entries())
            for (const o of operations.get(file) ?? [])
                ops.push({
                    node: o.node,
                    kind: o.kind,
                    path: resolve(o.path, inv.dir),
                    context: inv.context,
                    order: 0,
                    // An imported module's position among the entry's operations is not known: conditional.
                    conditional: o.conditional || inv.conditional || file !== entry,
                    content: o.content,
                    site: inv.sites.at(-1),
                    sites: inv.sites.length > 1 ? inv.sites : undefined,
                    key: [...inv.key, ...(file === entry ? [o.order] : [LAST, i, o.order])],
                });
    };

    // ---- Bash commands running a module (Stage 5 binds node / nodejs operands and node-shebang files) ----
    for (const e of g.edges) {
        if (e.rel !== "CALLS_SCRIPT") continue;
        const p = JSON.parse(e.props ?? "{}");
        const file = g.node(e.to).name;
        // Only what Stage 5 binds as a node process (not bun / deno, whose process APIs differ).
        const bound =
            p.mode === "interpreter" ? ["node", "nodejs"].includes(p.interpreter) : p.language === "javascript";
        if (!bound || !file || !closures.has(file)) continue;
        // Several possible targets (a file started from several directories): any one of them runs.
        for (const s of at(e.from)) emit(file, { ...s, conditional: s.conditional || !!p.ambiguousStart });
    }

    // ---- steps calling a local JavaScript action ----
    const envOf = new Map<string, string[]>(); // module file -> its EnvironmentEntry nodes
    for (const n of g.nodes.values())
        if (n.type === "EnvironmentEntry" && n.language === "javascript" && n.name !== "@") {
            const a = envOf.get(n.file!);
            if (a) a.push(n.id);
            else envOf.set(n.file!, [n.id]);
        }
    const flowsInto = new Map<string, { from: string; p: Record<string, unknown> }[]>();
    const callers = new Map<string, string[]>(); // Action -> calling Steps
    const ownerOf = new Map<string, string>(); // Step -> Job / Action
    for (const e of g.edges) {
        if (e.rel === "FLOWS_TO" && envOf.has(g.node(e.to).file ?? "") && g.node(e.to).type === "EnvironmentEntry") {
            const a = flowsInto.get(e.to);
            if (a) a.push({ from: e.from, p: JSON.parse(e.props!) });
            else flowsInto.set(e.to, [{ from: e.from, p: JSON.parse(e.props!) }]);
        }
        if (e.rel === "CALLS_ACTION" && g.node(e.from).type === "Step") {
            const a = callers.get(e.to);
            if (a) a.push(e.from);
            else callers.set(e.to, [e.from]);
        }
        if (e.rel === "HAS_STEP") ownerOf.set(e.to, e.from);
    }
    for (const e of g.edges) {
        if (e.rel !== "EXECUTES" || g.node(e.to).type !== "Module") continue;
        // A local action's entries, or the script of a github-script step (Phase 7: run by that step, GS12; its
        // working directory GITHUB_WORKSPACE, R9).
        const script = e.key === "script" && g.node(e.from).type === "Step";
        if (!script && g.node(e.from).type !== "Action") continue;
        if (JSON.parse(e.props ?? "{}").run === false) continue; // `pre` of a local action (J1: not run)
        const entry = fileOf.get(e.to)!;
        const post = e.key === "post";
        for (const step of script ? [e.from] : (callers.get(e.from) ?? [])) {
            const owner = g.node(ownerOf.get(step)!);
            const context: ExecContext = {
                ...(owner.type === "Job" ? { step, job: owner.id } : { step, job: null, action: owner.id }),
                ...(post ? { stage: "post" as const } : {}),
            };
            // J1 (ActionRunner.cs 113-137, StepsRunner.cs 71-74): post runs at job end, under post-if (default
            // always()), also after main failed: its operations may or may not happen.
            emit(entry, { context, sites: [step], dir: "", conditional: post, key: post ? [LAST] : [] });
            // GS5: after the script, the wrapper writes its encoded result with core.setOutput('result', …) (R11).
            const result = script
                ? resultContent(g, js.modules.find((m) => m.module === e.to)!.semantics.root.id)
                : null;
            if (result)
                ops.push({
                    node: result.node,
                    kind: "append",
                    path: { base: "runner-file", text: "GITHUB_OUTPUT" },
                    context,
                    order: 0,
                    conditional: false,
                    content: result.content,
                    site: step,
                    key: [LAST, LAST],
                });
            // J3: the process's environment, for the runner layer (GITHUB_ENV versions, STATE_ in post). Inputs it
            // reads as INPUT_ (bound to the Input / Argument, J2) are not the env context's.
            for (const file of closures.get(entry) ?? [])
                for (const n of envOf.get(file) ?? []) {
                    const props = flowsInto.get(n) ?? [];
                    if (props.some(({ p }) => p.via === "INPUT" && (p.site ?? step) === step)) continue;
                    reads.push({
                        node: n,
                        name: g.node(n).name!,
                        context,
                        site: step,
                        boundTo: props
                            .filter(({ p }) => p.channel === "environment" && p.site === step)
                            .map(({ from }) => from),
                    });
                }
        }
    }
    return { ops, reads };
}
