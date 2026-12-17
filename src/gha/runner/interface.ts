// What a program frontend reports to the runner layer (src/gha/runner/state.ts), in terms of graph node ids only: the
// file operations a program performs and the environment variables it reads but could not bind itself. The runner
// layer, not the frontend, decides what they mean on a GitHub Actions runner (runner files, env precedence, step
// outputs, lifecycle). Language-independent: the Bash adapter (src/bash/runner-adapter.ts) fills it from FileWrite /
// FileRead nodes and free reads; a JavaScript frontend would fill it the same way from `fs.writeFileSync` /
// `fs.appendFileSync` calls (path from the argument, content segments from a template literal's quasis and
// expressions), `core.exportVariable(name, v)` / `core.setOutput(name, v)` (an append to the GITHUB_ENV / GITHUB_OUTPUT
// runner file with the segments `name<<delim\n`, v, `\ndelim\n`) and `process.env.X` reads it cannot bind (EnvRead).
import type { FlowKind } from "../dataflow.js";

/** Where a program runs: the Step (for a composite action's inner step, that inner Step), its Job (null inside a
 * composite action definition) and, for composite inner steps, the Action. */
export type ExecContext = { step: string; job: string | null; action?: string };

/** A path a program names. `text`: normalised path relative to `base`, the runner file name (GITHUB_ENV …) for base
 * runner-file, null when not static. `startDirs`: when relative to a start directory that differs per invocation (a
 * shell file run from several directories), one candidate per start with its invoking site. */
export type PathRef = {
    base: "workspace" | "runner-temp" | "home" | "absolute" | "runner-file" | "unknown";
    text: string | null;
    startDirs?: { dir: string; site: string | null }[];
    reason?: string; // why the base is unknown
};

/** A piece of written text: static, or the value of a node spliced in (it may contain any text, newlines included). */
export type Segment = { text: string } | { value: string; kind?: FlowKind };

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
    flows?: false; // a read whose content reaches no node (READS only: e.g. `source` of a file the frontend cannot follow)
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
