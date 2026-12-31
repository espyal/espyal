// The graph's tables. Language-independent: every node of every frontend is a row of one `Node` table, told apart by
// `layer`, `language` and `type`; every relationship is a Node -> Node table with the same generic columns. A new
// frontend adds rows and, at most, new relationship names; it never changes a table's columns.
import { createHash } from "node:crypto";

export const NODE = "Node";
export const SOURCE = "Source"; // file text, so locations can be sliced back to code
export const META = "Meta"; // facts about the generation run (duration, counts), as key/value strings
/** Version of the tables and relationship vocabulary; stored in Meta.schemaVersion. Databases of another version are
 * refused on open. 1: Phase 1, 2: Phase 2 (neither recorded it), 3: data flow (READS, WRITES, FLOWS_TO), 4: shell
 * scripts (bash AST rows, shell File nodes, Interpolation; Meta.shellParser; CALLS_SCRIPT), 5: runner state (layer
 * "state": RunnerResource, ResourceVersion), 6: JavaScript (javascript AST rows and File nodes; Meta.jsParser; CALLS,
 * IMPORTS), 7: external action summaries (synthetic ActionModel nodes, ExternalReference -REFERS_TO-> ActionModel,
 * CALLS_ACTION resolution props, summary FLOWS_TO between external input and output identities; Meta.actionModels),
 * 8: command semantics (BuildTarget and Hook nodes, synthetic CommandModel nodes; RESOLVES_TO, CONFIGURED_BY; `effects`
 * and `wrappers` of a ShellCommand), 9: settings on GitHub (DeploymentEnvironment and RepositorySettings nodes;
 * USES_ENVIRONMENT, LIVE_TRIGGER; `allowed`, `source` and `detail` of a Trigger). */
export const SCHEMA_VERSION = 9;

// `end` is a Cypher keyword, hence *Offset (as in TaintWire).
export const NODE_COLUMNS = {
    id: "STRING PRIMARY KEY",
    layer: "STRING",
    language: "STRING",
    type: "STRING",
    file: "STRING",
    startOffset: "INT64",
    endOffset: "INT64",
    line: "INT64",
    col: "INT64",
    endLine: "INT64",
    endCol: "INT64",
    name: "STRING",
    value: "STRING",
    props: "STRING",
} as const;

// Every relationship table has these columns; anything relationship-specific beyond them goes in `props` (JSON).
export const REL_COLUMNS = { key: "STRING", idx: "INT64", props: "STRING" } as const;

/** repository: Repository/File; ast: native parser nodes (YAML, expressions in YAML scalars, shell, JavaScript);
 * semantic: meaning derived from the AST, each node DERIVED_FROM one AST node; synthetic: declarations the platform
 * provides, which no repository source declares (GitHub contexts, secret and variable identities); reference: targets
 * that are not in the repository (external) or could not be found (unresolved); diagnostic: parser and pass reports;
 * state: runner-managed state (environment, outputs, files …) and its versions over a job's steps. */
export type Layer = "repository" | "ast" | "semantic" | "synthetic" | "reference" | "diagnostic" | "state";

/** Every relationship Espyal generates, in layer order. Each table exists from open(), so an unused one is zero rows. */
export const RELATIONS = [
    // structural
    "CONTAINS",
    "SON",
    "HAS_KEY",
    "HAS_VALUE",
    "REFERS_TO",
    // GitHub Actions semantics
    "DERIVED_FROM",
    "HAS_TRIGGER",
    // the HAS_TRIGGER edges whose trigger no known setting of the repository blocks
    "LIVE_TRIGGER",
    "HAS_JOB",
    "HAS_STEP",
    "DEPENDS_ON",
    "PRECEDES",
    "DECLARES",
    "SCOPES",
    "CALLS_ACTION",
    "CALLS_WORKFLOW",
    "EXECUTES",
    "CALLS_SCRIPT",
    // a command to the code a configuration file makes it run, and to that file
    "RESOLVES_TO",
    "CONFIGURED_BY",
    "HAS_PERMISSION",
    "HAS_CONDITION",
    "USES_ENVIRONMENT",
    // GitHub Actions expressions, resolution and invocation bindings
    "HAS_EXPRESSION",
    "HAS_DEFAULT",
    "BINDS_INPUT",
    "BINDS_OUTPUT",
    // data flow (TaintWire's names): access and value propagation
    "READS",
    "WRITES",
    "FLOWS_TO",
    // JavaScript (Phase 6): call sites to the functions they call, modules to the modules they import
    "CALLS",
    "IMPORTS",
] as const;
export type Rel = (typeof RELATIONS)[number];

export type NodeRow = {
    id: string;
    layer: Layer;
    language: string | null;
    type: string;
    file: string | null; // repository-relative POSIX path of the owning file
    startOffset: number | null; // UTF-16 offsets, end exclusive
    endOffset: number | null;
    line: number | null; // 1-based
    col: number | null; // 0-based
    endLine: number | null;
    endCol: number | null;
    name: string | null;
    value: string | null;
    props: string | null; // JSON
};

export type EdgeRow = {
    rel: Rel;
    from: string;
    to: string;
    key: string | null;
    idx: number | null;
    props: string | null;
};

/** Deterministic id: `<Type>_<16 hex of sha256(parts)>`. Same inputs, same id, in every run. */
export const nodeId = (type: string, ...parts: (string | number)[]) =>
    `${type}_${createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16)}`;
