// What a program frontend reports to the runner layer (src/gha/runner/state.ts), in terms of graph node ids only: the
// file operations a program performs and the environment variables it reads but could not bind itself. The runner
// layer, not the frontend, decides what they mean on a GitHub Actions runner (runner files, env precedence, step
// outputs, lifecycle). Language-independent: the Bash adapter (src/bash/runner-adapter.ts) fills it from FileWrite /
// FileRead nodes and free reads; the JavaScript adapter (src/javascript/runner-adapter.ts) the same way from
// `fs.writeFileSync` / `fs.appendFileSync` calls (path from the argument, content segments from a template literal's
// quasis and expressions), `core.exportVariable(name, v)` / `core.setOutput(name, v)` (an append to the GITHUB_ENV /
// GITHUB_OUTPUT runner file with the segments `name<<delim\n`, v, `\ndelim\n`) and the environment a JavaScript
// action's process reads (EnvRead).
import type { FlowKind } from "../dataflow.js";

/** Where a program runs: the Step (for a composite action's inner step, that inner Step), its Job (null inside a
 * composite action definition) and, for composite inner steps, the Action. `stage: "post"`: a JavaScript action's post
 * entry, which the runner runs at job end, after every step (phase6-js-runtime.md J1). */
export type ExecContext = { step: string; job: string | null; action?: string; stage?: "post" };

/** A path a program names. `text`: normalised path relative to `base`, the runner file name (GITHUB_ENV …) for base
 * runner-file, null when not static. `startDirs`: when relative to a start directory that differs per invocation (a
 * shell file run from several directories), one candidate per start with its invoking site. */
export type PathRef = {
    base: "workspace" | "runner-temp" | "home" | "absolute" | "runner-file" | "unknown";
    text: string | null;
    startDirs?: { dir: string; site: string | null }[];
    reason?: string; // why the base is unknown
    tree?: true; // every file under `text` (a directory with all its descendants), e.g. an artifact's or a cache's path
};

/** A piece of written text: static, or the value of a node spliced in (it may contain any text, newlines included).
 * `delimited`: a heredoc value whose delimiter it cannot contain (@actions/core's random `ghadelimiter_<uuid>`, which
 * the toolkit refuses to write if the value contains it, J4: file-command.ts 27-47): it cannot start records. */
export type Segment = { text: string } | { value: string; kind?: FlowKind; delimited?: true };

/** One file operation of a program. */
export type ResourceOperation = {
    node: string; // the semantic node of the operation (FileWrite / FileRead …)
    kind: "write" | "append" | "read";
    path: PathRef;
    context: ExecContext;
    order: number; // execution-order key among the operations of one context
    conditional: boolean; // inside a branch, loop, function or background job, or only possibly reached
    content?: Segment[]; // for writes whose text structure is statically known; the concatenation is the text
    value?: string; // node whose FLOWS_TO carries the written content when `content` is absent (default: node)
    site?: string; // the command that started the program, when the operation is in code run from another program
    sites?: string[]; // when several nested commands started it: all of them, outermost first (`site` is the last)
    flows?: false; // content that reaches no node: a read (e.g. `source` of a file the frontend cannot follow), a write
    // whose written value has no node (a credential an action writes from an input's default)
    reader?: string; // the node that performs a read for `node` (READS from it; default: node)
    caller?: string; // an inner step's operation that happens only when this calling step invokes the composite action
    // Rows an action summary contributes (Phase 7): their provenance, the channel of their flows, extra version props.
    summary?: {
        model: string;
        rule: string[];
        channel?: string;
        kind?: FlowKind;
        hidden?: false; // a file set's read leaves out hidden files and directories (`.`-prefixed)
        props?: Record<string, unknown>;
        possible?: true; // the model may not hold for the ref (a major tag verified at one commit, NV1): flows possible
        // A write of one joined version fed by several producers (a download's, a restore's matches), each FLOWS_TO
        // with its own props (match evidence); `value` is ignored.
        from?: { value: string; props: Record<string, unknown> }[];
    };
};

/** A free read of the process environment the frontend could not bind itself (or bound to YAML / runner sources). */
export type EnvRead = {
    node: string; // the node that receives the value
    name: string;
    context: ExecContext;
    site?: string; // invocation site when the reading process is a child started at that site
    boundTo?: string[]; // YAML EnvironmentEntry / RunnerVariable sources the frontend already bound
    kind?: FlowKind;
    certainty?: "possible"; // the environment is one of several values the read may see
    reader?: string; // the node that performs the read (READS from it; default: node)
};
