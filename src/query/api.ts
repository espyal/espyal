// Espyal query API, version 1 (`espyal/query`): the data a query pack's `.esq` modules export, and the findings the
// engine returns. Types and constants only; the imports are type-only, so `import type { EsqRule } from
// "espyal/query"` in a `.esq` file is erased by type stripping and the loader never resolves it.
//
// A query module builds plain data (objects, arrays, strings, numbers, booleans): Cypher text and flow options. No
// function or class instance in an export is accepted, and no query code runs against the graph: graph matching is
// read-only Cypher over the database, data flow is the engine's context-sensitive traversal (`FlowGraph.trace`).
import type { InputRole } from "../actions/types.js";
import type { Rel } from "../schema.js";

export type { InputRole, Rel };

/** Version of this API. A pack declares it in its package.json (`"espyal": {"queryApi": 1, ...}`); another value is
 * refused. Bumped only for breaking changes; additive fields keep the version. */
export const QUERY_API = 1;

/** Graph schema versions (`Meta.schemaVersion`) this engine's query API describes. A pack lists the versions its
 * Cypher was written for (`"graphSchema": [9]`); a pack that does not list the engine's version is refused. */
export const GRAPH_SCHEMAS: readonly number[] = [9];

/** How bad a violation is if true (TaintWire's scale). A rule property; evidence never changes it. */
export type Severity = "info" | "low" | "medium" | "high" | "critical";
/** Every severity, least severe first. */
export const SEVERITIES: readonly Severity[] = ["info", "low", "medium", "high", "critical"];

/** How sure the evidence is, from the engine's fixed table (`src/query/run.ts`, `confidence`). Never numeric. */
export type Confidence = "high" | "medium" | "low";

/** Certainty of a flow edge or path as the graph records it (a path's is its weakest edge's). */
export type Certainty = "definite" | "conditional" | "possible";
/** Every certainty, strongest first. */
export const CERTAINTIES: readonly Certainty[] = ["definite", "conditional", "possible"];

/** `confirmed`: modelled evidence with no uncertainty beyond action-summary provenance. `possible`: the finding
 * depends on a condition, an assumption or incomplete analysis (see the finding's `uncertainty`). */
export type Status = "confirmed" | "possible";

/** Node types of graph schema 9 (`docs/reference/node-types.md`). Native AST types of the YAML, Bash and JavaScript
 * parsers (`Pair`, `CallExpr`, `MemberExpression` …) are also node types: hence the open fallback. */
export type NodeType =
    | "Repository"
    | "File"
    | "Diagnostic"
    | "Document"
    | "YAMLMap"
    | "YAMLSeq"
    | "Pair"
    | "Scalar"
    | "Alias"
    | "Workflow"
    | "Action"
    | "Trigger"
    | "Job"
    | "Step"
    | "Input"
    | "Output"
    | "EnvVar"
    | "Permission"
    | "DeploymentEnvironment"
    | "RepositorySettings"
    | "Condition"
    | "Script"
    | "Expression"
    | "MatrixVariable"
    | "DefaultValue"
    | "Argument"
    | "CallOutput"
    | "ImplicitInput"
    | "EnvironmentEntry"
    | "ContextAccess"
    | "IndexAccess"
    | "Literal"
    | "Star"
    | "FunctionCall"
    | "Unary"
    | "Binary"
    | "Logical"
    | "Grouping"
    | "BuildTarget"
    | "Hook"
    | "CommandModel"
    | "ShellProcess"
    | "ShellFunction"
    | "ShellCommand"
    | "ShellVariable"
    | "ShellParameter"
    | "StandardStream"
    | "FileWrite"
    | "FileRead"
    | "Interpolation"
    | "Module"
    | "Scope"
    | "Variable"
    | "Function"
    | "Parameter"
    | "Export"
    | "OpaqueCall"
    | "ProcessArgument"
    | "ChildProcess"
    | "RunnerResource"
    | "ResourceVersion"
    | "Context"
    | "ContextProperty"
    | "Secret"
    | "Global"
    | "ActionModel"
    | "RunnerVariable"
    | "ExternalReference"
    | "UnresolvedReference"
    | (string & {});

/** Forward end kinds of `FlowGraph.boundary`: why a value goes no further (`docs/architecture/traversal.md`, Ends).
 * The values a flow rule's `unknowns` may list. */
export const END_KINDS = [
    "command-text",
    "process-environment",
    "condition",
    "external-input",
    "action-program",
    "action-environment",
    "unresolved-callee",
    "field",
    "unused",
    "context",
    "bound",
    "external-command",
    "unsupported-language",
    "eval",
    "dynamic-command",
    "builtin",
    "file-write",
    "runner-file",
    "log",
    "discarded",
    "unread-variable",
    "unread-argument",
    "uncalled",
    "unresolved-script",
    "unsupported-dialect",
    "unparsed-script",
    "ineffective-env",
    "unmodelled",
    "unknown-call",
    "file-path",
    "child-process",
    "unimported-export",
    "unread-parameter",
    "unread-definition",
    "unanalysed-reader",
    "unanalysed-preload",
    "action-input",
    "action-output",
    "source-text",
    "runner-state",
    "file-state",
    "dropped-record",
    "unknown-record",
    "job-summary",
    "path-entry",
    "unreferenced-output",
] as const;
/** A forward end kind (see `END_KINDS`). */
export type EndKind = (typeof END_KINDS)[number];

/** Parameters an annotation query (`interceptors`, `exclusions`) of a flow rule may use: `$sink` and `$source` (node
 * ids) and `$path` (the finding's path node ids, source first). A graph rule's get `$sink` (the row's id) and `$path`
 * (the row's id, then its `evidence` ids). */
export const ANNOTATION_PARAMS = { flow: ["sink", "source", "path"], graph: ["sink", "path"] } as const;
// `$path` is the ordered list of node ids only; an annotation that needs the edges matches `FLOWS_TO` between
// consecutive ids itself.

/**
 * A set of graph nodes, chosen by read-only Cypher over the single `Node` table and its relationship tables. Each
 * query must `RETURN` a column `id` (a node id). Optional columns: `kind` (a short label for the row, shown in
 * findings), `certainty` (`definite | conditional | possible`, for a graph rule whose fact is itself uncertain) and
 * `evidence` (a list of node ids, a graph rule finding's related locations) and `anchor` (a node id: the finding's
 * primary location when it is not the row's node, e.g. the `${{ }}` Expression of a sink Interpolation that spans a
 * multi-line command; the row's node becomes a related location). Rows of all queries are merged by `id`
 * (first row wins). Writes, `CALL`, `LOAD`, `COPY`, `EXPORT` and several statements in one string are refused when
 * the pack loads.
 */
export interface EsqSelector {
    /** One query, or variants whose rows are merged. */
    cypher: string | string[];
    /**
     * Parameter binding (TaintWire's `uses`): `$name` in the Cypher is the list of ids selector `uses[name]` returns.
     * Every `$name` a query uses must be bound here and the selectors must not form a cycle. If a bound selector is
     * empty, so is this one (its queries do not run).
     */
    uses?: Record<string, EsqSelector>;
}

/** A barrier: nodes a value may not pass, an exact cut in the flow traversal, with the reason the cut is sound. */
export interface EsqBarrier extends EsqSelector {
    /** Why a value passing these nodes cannot violate the rule's invariant in this sink context, with its citation. A
     * flow that reaches a sink only through a barrier is reported as a suppressed finding with this reason. */
    reason: string;
}

/** Bounds on one rule's work. Reaching any of them is recorded as a `truncated` unknown; nothing is dropped
 * silently. */
export interface EsqBounds {
    /** Most hops on one flow path. Default 100 (the traversal's default). */
    maxDepth?: number;
    /** Most nested invocations (call-string length) on one flow path. Default 8. */
    maxCallDepth?: number;
    /** Most traversal states, summed over all of the rule's searches. Default 2,000,000. */
    maxStates?: number;
    /** Most findings the rule reports. Default 1,000. */
    maxFindings?: number;
}

/** What every rule declares: identity and the metadata findings, SARIF and `espyal rules explain` show. */
export interface EsqRuleBase {
    /** Stable id, unique in the pack; convention `<category>/<slug>`, matching the file `rules/<category>/<slug>.esq`.
     * Letters, digits, `.`, `_`, `-`, `/`. Never reuse an id for a different rule. */
    id: string;
    /** Short human title. */
    name: string;
    /** One-line message of every finding. */
    message: string;
    /** What the rule detects and why it matters. */
    description: string;
    /** How bad a violation is if true. */
    severity: Severity;
    /** The invariant a finding violates, as one sentence: the finding's explanation. */
    invariant: string;
    /** Where the rule applies (triggers, platforms, file kinds), in words. */
    context?: string;
    /** Graph vocabulary the rule relies on. `relationships` are checked against the schema's when the pack loads;
     * `nodeTypes` are documentation (native AST types are open-ended). */
    requires?: { nodeTypes?: NodeType[]; relationships?: Rel[] };
    /** Known blind spots and over-approximations. */
    limitations?: string[];
    /** How to fix a finding. */
    remediation: string;
    /** CWE ids, e.g. `CWE-78`. */
    cwe?: string[];
    /** Categories of the evaluation taxonomy this rule covers. */
    taxonomy?: string[];
    /** Published guidance the rule is based on (URLs or citations); at least one. */
    references: string[];
    /** Free-form tags (SARIF `properties.tags`). */
    tags?: string[];
    /** Named rule sets this rule belongs to, selectable with `--rules <set>`. */
    ruleset?: string[];
    /** Eligible for Espyal Red: a violation can lead to a compromise that reaches others. Independent of `severity` and
     * `ruleset`; missing means false. */
    red?: boolean;
    /**
     * Rule chaining: ids of rules that run first. Their unsuppressed findings' primary-location node ids are the
     * Cypher parameter `$flagged` in this rule's selectors (a list, possibly empty); `$flagged` is bound only when
     * `after` is present. Unknown ids and cycles are refused when the pack loads. Selecting this rule with `--rules`
     * runs its `after` rules too; their findings are reported only if they are selected themselves.
     */
    after?: string[];
    /**
     * Annotation queries run once per finding (TaintWire's `interceptors`), with the parameters `ANNOTATION_PARAMS`
     * lists. Each must `RETURN id, kind, text` and may `RETURN barrier`. A row with a non-null `barrier` (why the
     * value is fully restricted at this sink) keeps the finding but marks it suppressed with that reason, as js-recon
     * does; a row without one is reported with the finding as an annotation, and lowers its confidence one level only
     * when its `kind` is `guard` (a condition or check the value must pass; other kinds, such as quoting, explain).
     */
    interceptors?: string[];
    /** Queries run once per finding, with the same parameters as `interceptors`, that drop it when they return a
     * row. A query that does not read `$path` drops the finding on any row; one that reads `$path` drops it only when
     * it returns a row on every witness path from the source to the sink (up to a bound; past it the finding is
     * dropped with a `truncated` unknown). Must `RETURN id`. */
    exclusions?: string[];
    /** Work bounds. */
    bounds?: EsqBounds;
}

/** A graph rule: every row of `match` is a finding located at its `id` node. */
export interface EsqGraphRule extends EsqRuleBase {
    /** Rule kind. */
    kind: "graph";
    /** The violating nodes. */
    match: EsqSelector | EsqSelector[];
}

/** A flow rule: a value from a `sources` node reaching a `sinks` node on the context-sensitive flow graph. */
export interface EsqFlowRule extends EsqRuleBase {
    /** Rule kind. */
    kind: "flow";
    /** Where the values of interest start. */
    sources: EsqSelector | EsqSelector[];
    /** Where such a value must not arrive. The sink is a finding's primary location. */
    sinks: EsqSelector | EsqSelector[];
    /** Nodes a value may not pass: exact traversal cuts, each with its reason. */
    barriers?: EsqBarrier[];
    /** Forward end kinds reported as opaque flows (`EsqUnknown`) when a source value reaches them, instead of being
     * ignored. Never findings. */
    unknowns?: EndKind[];
    /** The weakest path certainty still reported. Default `possible` (all). */
    accept?: Certainty;
    /** Whether flow edges an action summary contributed (`source: "summary"`) are followed. Default true. */
    summaries?: boolean;
}

/** How sure one transition of a chain is, best first. `confirmed`: what was read shows it. `conditional`: it needs
 * something that may or may not hold (an `if:`). `unknown`: it depends on a fact that could not be read. `blocked`: a
 * verified control stops it. The state of a chain is the last of its steps' in this order. */
export const CHAIN_STATES = ["confirmed", "conditional", "unknown", "blocked"] as const;
export type ChainState = (typeof CHAIN_STATES)[number];
/** Whether somebody of the project has to act, unknowingly, before a transition happens. */
export const INTERACTIONS = ["none", "maintainer"] as const;
export type Interaction = (typeof INTERACTIONS)[number];

/** One way from something reached before to something new. Its queries get `$flagged`: the nodes that the rules of
 * `after` reached (a finding's primary location, a capability's node). They `RETURN from` (one of those), `id` (the node
 * reached) and `text` (what happens, as a sentence), and may return `state` (default `confirmed`), `interaction`
 * (default `none`) and `evidence` (node ids that show it, such as the control). */
export interface EsqLink extends EsqSelector {
    /** Ids of detection or capability rules. */
    after: string[];
}

/** A capability rule: what somebody holds after a finding, for example write access to the repository. Never a finding. */
export interface EsqCapabilityRule extends EsqRuleBase {
    /** Rule kind. */
    kind: "capability";
    /** How it is obtained. */
    links: EsqLink[];
}

/** A consequence rule: a second-level sink, and how capabilities lead to it. Its results are chains, not findings. */
export interface EsqConsequenceRule extends EsqRuleBase {
    /** Rule kind. */
    kind: "consequence";
    /** What is reached, in one word (`pypi`, `npm`, `release`, `container`). */
    target: string;
    /** Where that happens in the repository. Each query must `RETURN id, job` (the job it runs in). Listed in the
     * result also when nothing leads there. */
    sinks: EsqSelector | EsqSelector[];
    /** How it is reached: every link ends at one of `sinks`. */
    links: EsqLink[];
}

/** A rule of query API v1. A `.esq` file's `export default` is one rule or a list of them; a file without a default
 * export is a library of shared selectors and strings. */
export type EsqRule = EsqGraphRule | EsqFlowRule | EsqCapabilityRule | EsqConsequenceRule;

/** The metadata of a rule, without its queries (as results and SARIF carry it). */
export type EsqRuleMeta = Omit<EsqRuleBase, "interceptors" | "exclusions" | "bounds"> & {
    kind: EsqRule["kind"];
    /** Of a consequence rule. */
    target?: string;
};

/** A place in the repository. Lines and columns are 1-based (SARIF's convention); columns count UTF-16 units. */
export interface EsqLocation {
    /** Node id in the graph. */
    node: string;
    /** Node type. */
    type: string;
    /** Node name, when it has one. */
    name: string | null;
    /** Repository-relative POSIX path; null for synthetic nodes (contexts, secrets, action models). */
    file: string | null;
    /** First line. */
    startLine: number | null;
    /** First column. */
    startCol: number | null;
    /** Last line. */
    endLine: number | null;
    /** Column after the last character. */
    endCol: number | null;
}

/** One hop of a finding's flow path (the `FLOWS_TO` edge's properties that matter for review). */
export interface EsqPathEdge {
    /** Node the value leaves. */
    from: string;
    /** Node the value reaches. */
    to: string;
    /** Flow kind (`value`, `transform`, `select` …). */
    kind: string | null;
    /** How the value moves (`expression`, `summary`, `RECORD` …). */
    via: string | null;
    /** Edge certainty. */
    certainty: Certainty;
    /** `enter` or `exit` for an edge crossing an invocation. */
    call?: string;
    /** The invocation site of `call`. */
    site?: string;
    /** `summary` for an edge an action summary contributed. */
    source?: string;
    /** The ActionModel id of a summary edge. */
    model?: string;
    /** Rule ids of the action-summary sources a summary edge rests on. */
    rule?: string[];
    /** The edge returns to a caller the traversal does not know. */
    unknownCaller?: true;
    /** `assumed-checkout`: the edge enters or leaves a repository file assumed checked out as in the snapshot. */
    workspace?: string;
}

/** A node of a finding's flow path, with its call string. */
export type EsqPathNode = EsqLocation & {
    /** Call string (invocation site ids, outermost first). */
    context: string[];
};

/** A finding's evidence: the flow path (flow rules) or the row's evidence nodes (graph rules). */
export interface EsqEvidence {
    /** The `kind` column of the sink's (flow) or row's (graph) selector row, if any. */
    kind?: string;
    /** Path certainty (the weakest edge); for a graph rule its `certainty` column, else `definite`. */
    certainty: Certainty;
    /** The ordered flow path, source first. */
    path?: { nodes: EsqPathNode[]; edges: EsqPathEdge[] };
    /** How the value lands at the sink (`FlowGraph.boundary(sink, "forward")`). */
    landing?: { kind: string; detail: string };
    /** Further nodes a graph rule's row named (`evidence` column). */
    nodes?: EsqLocation[];
    /** Runner resources the path passes (`ResourceVersion` nodes). */
    resources?: {
        node: string;
        resource: string | null;
        kind: string | null;
        name: string | null;
        certainty: string;
    }[];
}

/** Where a finding executes: the workflow, job and step around its primary location or around the outermost
 * invocation site of its call string (a script's or action's caller). */
export interface EsqContext {
    /** The workflow. */
    workflow?: EsqLocation;
    /** The job. */
    job?: EsqLocation;
    /** The step. */
    step?: EsqLocation;
    /** The workflow's trigger events, sorted. For a location reached with no call string inside a definition that is
     * invoked (a local action, a reusable workflow), the union of the triggers of every workflow that reaches the
     * definition through local `CALLS_ACTION` / `CALLS_WORKFLOW` edges (transitively), with `entry: "any-caller"`. */
    triggers: string[];
    /** `any-caller`: the location was analysed as a definition, for any of its callers (see `triggers`). */
    entry?: "any-caller";
    /** Call string of the primary location (invocation site ids, outermost first). */
    callString: string[];
}

/** An action summary a finding's path rests on. */
export interface EsqModel {
    /** ActionModel node id. */
    id: string;
    /** `owner/repo` of the action. */
    action: string;
    /** Version (tag) of the model. */
    version: string;
    /** `official` or `third-party`. */
    provenance: string;
}

/** A row of an interceptor query. */
export interface EsqAnnotation {
    /** What the row is (a guard, a check, quoting …). */
    kind: string;
    /** Human text. */
    text: string;
    /** Where. */
    location: EsqLocation;
    /** Why the value is fully restricted at the sink (the finding is then suppressed). */
    barrier?: string;
}

/** Kinds of uncertainty, the rows of the confidence table (`src/query/run.ts`). */
export type UncertaintyKind =
    | "conditional"
    | "possible"
    | "summary"
    | "major-line"
    | "unknown-caller"
    | "assumed-checkout"
    | "any-caller"
    | "guard"
    | "truncated";

/** A setting of the repository on GitHub that keeps a workflow from starting. */
export interface EsqBlock {
    /** The event that cannot start it. */
    event: string;
    /** The trigger in the workflow file. */
    location: EsqLocation;
    /** `api`: GitHub reports the setting. `observed`: it follows from recent workflow runs. */
    source: string;
    /** The setting. */
    detail: string;
    /** When the settings were read. */
    checkedAt: string;
}

/** One finding. Deterministic: the same graph and pack give the same JSON. */
export interface EsqFinding {
    /** Stable id: 16 hex digits of sha256 of `dedupKey`. */
    id: string;
    /** Rule id. */
    ruleId: string;
    /** Rule kind. */
    ruleKind: "graph" | "flow";
    /** Rule severity. */
    severity: Severity;
    /** Engine-derived confidence (fixed table). */
    confidence: Confidence;
    /** `confirmed` or `possible`. */
    status: Status;
    /** The rule's message. */
    message: string;
    /** Primary location: the sink (flow) or the row's node (graph). SARIF's first location. */
    location: EsqLocation;
    /** The flow's source node (it may have no file: a context property). */
    source?: EsqLocation;
    /** Further located places: the source and intermediate path nodes, or a graph row's evidence nodes. */
    related: (EsqLocation & { role: "source" | "step" | "evidence" | "annotation" })[];
    /** Execution context. */
    context: EsqContext;
    /** Evidence. */
    evidence: EsqEvidence;
    /** `native` when no path edge came from an action summary, else `summary` with the models. */
    provenance: { kind: "native" | "summary"; models: EsqModel[] };
    /** What makes the evidence less than certain: the confidence table's rows that applied. */
    uncertainty: { kind: UncertaintyKind; detail: string; node?: string }[];
    /** Rows of the rule's interceptors. */
    annotations: EsqAnnotation[];
    /** The violated invariant. */
    explanation: string;
    /** How to fix it. */
    remediation: string;
    /** Set when a barrier or an interceptor row fully restricts the value: the finding is reported but suppressed. */
    suppression?: { by: "barrier" | "interceptor"; reason: string };
    /** Set when the finding needs an event that these settings of the repository block: it is not reachable while they
     * stay as they are. It is not fixed. */
    blockedBy?: EsqBlock[];
    /** `ruleId|primary location|source node id`: findings with equal keys are one (the best evidence is kept). */
    dedupKey: string;
}

/** One transition of a chain, or its finding (the first step). */
export interface EsqChainStep {
    /** The rule that says so. */
    ruleId: string;
    /** What is reached. */
    location: EsqLocation;
    state: ChainState;
    interaction: Interaction;
    /** What happens, or what stops it. */
    text: string;
    /** Further places that show it. */
    evidence?: EsqLocation[];
}

/** What somebody holds after a finding. */
export interface EsqCapability {
    ruleId: string;
    /** The finding it starts from (`EsqFinding.id`). */
    findingId: string;
    location: EsqLocation;
    state: ChainState;
    interaction: Interaction;
    steps: EsqChainStep[];
}

/** A second-level sink, whether or not something leads there. */
export interface EsqChainSink {
    ruleId: string;
    target: string;
    location: EsqLocation;
    job: EsqLocation;
}

/** A finding and what it leads to: the best path from one finding to one sink. */
export interface EsqChain {
    /** Stable id: from the rule, the finding and the place of the sink. */
    id: string;
    ruleId: string;
    target: string;
    severity: Severity;
    message: string;
    findingId: string;
    /** The weakest state of its steps. */
    state: ChainState;
    interaction: Interaction;
    sink: EsqChainSink;
    /** In order; the first one is the finding. */
    steps: EsqChainStep[];
}

/** Opaque or truncated analysis, reported apart from findings. */
export interface EsqUnknown {
    /** Rule id. */
    ruleId: string;
    /** `opaque`: a source value reached an end kind the rule lists in `unknowns`. `truncated`: a bound was hit. */
    reason: "opaque" | "truncated";
    /** The source the search started from. */
    source?: EsqLocation;
    /** Where the value ended (opaque) or where the bound was hit. */
    end?: EsqLocation;
    /** The end kind and its explanation, or `bound` and the bound reached. */
    boundary: { kind: string; detail: string };
}

/** The result of running rules over one graph. */
export interface EsqResult {
    /** The engine. */
    tool: { name: "espyal"; version: string; queryApi: number };
    /** The query pack (from its package.json). */
    pack: { name: string; version: string };
    /** The graph's schema version. */
    graphSchema: number;
    /** The rules that ran, in id order. */
    rules: EsqRuleMeta[];
    /** Findings (suppressed ones included), sorted by file, line, column, rule and id. */
    findings: EsqFinding[];
    /** The repository settings the graph was built with, if any. */
    settings?: { repository: string; checkedAt: string };
    /** Findings with `blockedBy` that `hideBlocked` left out. */
    hiddenFindings?: number;
    /** Set when capability or consequence rules ran: what the findings give, the second-level sinks of the repository,
     * and the chains between them. None of these is a finding. */
    capabilities?: EsqCapability[];
    sinks?: EsqChainSink[];
    chains?: EsqChain[];
    /** Opaque and truncated flows, sorted. */
    unknowns: EsqUnknown[];
    /** Rules that failed, with the error. */
    errors: { ruleId: string; message: string }[];
}
