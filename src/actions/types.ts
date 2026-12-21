// Declarative summaries of external GitHub Actions: what an action does with its inputs and what its outputs hold, one
// model per verified version (or major line), every fact citing a rule of the Phase 7 primary-source notes (rules.ts).
// Language independent: nothing here knows the YAML, GitHub Actions, shell or JavaScript frontends or the graph; the
// GitHub Actions pass applies a resolution (registry.ts) to its invocation sites.

/** A rule id of the primary-source notes: "UA1", "CO4", "R9", "S1.2" … (rules.ts lists every one with its citation). */
export type RuleRef = string;
export type Source = { id: RuleRef; text: string; cite: string };
/** A verified commit of the action and its release tag. */
export type Revision = { sha: string; tag: string };
/** How a `uses:` ref selected a model: an exact listed SHA, an exact verified release tag (mutable), or a major tag. */
export type Match = "revision" | "tag" | "major";
/** How a value relates to the value it comes from (the subset of the data-flow kinds summaries use). */
export type TransferKind = "value" | "transform" | "select";

/** What the action does with an input. code: run as a program; selector: chooses what is read (files, artifacts, cache
 * entries, runs); destination: where something is written; parameter: configures the action's behaviour; credential:
 * a token or key the action authenticates with; data: content the action stores or sends. */
export type InputRole = "code" | "selector" | "destination" | "parameter" | "credential" | "data";
export type InputModel = {
    name: string; // as declared in action.yml (matched case-insensitively, as the runner does)
    default?: string; // action.yml default: a literal or a platform expression text (evaluated by the runner, R2)
    role: InputRole;
    does: string; // what the action does with it (neutral, one line)
    rules: RuleRef[];
    possible?: true; // in a major-line model: not present at every tag of the line
    fallback?: string; // what the action's code uses when the input is empty (with `rules`)
};

/** What an output holds. input: an input's value (see transfers); platform: set from run or service data (ids, URLs,
 * digests, SHAs, match results); resource: read from a stored resource (an artifact list, a cache entry's key);
 * embedded: computed by embedded code the action runs; unknown: not modelled. */
export type OutputValue = "input" | "platform" | "resource" | "embedded" | "unknown";
export type OutputModel = {
    name: string;
    value: OutputValue;
    does: string;
    rules: RuleRef[];
    possible?: true; // in a major-line model: not present at every tag of the line
};
/** An input's value reaching an output (the output may also hold other values when `certainty` is possible). */
export type Transfer = {
    from: string;
    to: string;
    kind: TransferKind;
    certainty: "definite" | "possible";
    rules: RuleRef[];
};

/** A resource the action reads or writes, for the runner-state model (Stage 4) and the effect model (Stage 5). */
export type Effect = {
    op: "read" | "write" | "delete";
    resource: "workspace-files" | "files" | "artifact" | "cache" | "git-config" | "runner-file" | "temp-files";
    stage: "main" | "post";
    what: string;
    inputs?: string[]; // inputs that select or parameterise it
    condition?: string; // when it happens, as a neutral description
    rules: RuleRef[];
    possible?: true;
};
/** Embedded code an input carries (github-script), for the embedded-language frontend (Stage 3). */
export type Embedded = {
    input: string;
    language: "javascript";
    form: "async-function-body";
    parameters: { name: string; binding: string }[]; // wrapper parameters in order, with what each is bound to
    result: { output: string; encodingInput: string; encodings: Record<string, string>; rules: RuleRef[] };
    toolkit: Record<string, string>; // bundled package -> version
    rules: RuleRef[];
};

/** What the runner-state layer applies at an invocation (Phase 7 Stage 4): the effects above in a form it can act on.
 * checkout: the workspace tree at a revision under `path`, and `<path>/.git/config` holding the token while
 * persist-credentials (removed in post). upload: the files under `path` into a run artifact (`defaultName` when `name`
 * is omitted, where the version's manifest states it). download: artifacts into files under `path`, laid out per
 * `layout` (DA3 at v8, the v4 formula of S1.1, DW6 at v6 / v2.27.0 and at v28), from this run or another (`selection`:
 * official = another run only with github-token and run-id, DA5; search = a run the service search picks, DW1). cache:
 * restore by key / restore-keys into the files at `path`, save the files under `path` under key (main or post, with
 * the condition its manifest states). */
export type ResourceModel =
    | { kind: "checkout"; rules: RuleRef[] }
    | { kind: "upload"; defaultName?: string; hiddenFiles: "excluded" | "line"; rules: RuleRef[] }
    | {
          kind: "download";
          layout: "v8" | "v4" | "dawidd6" | "dawidd6-v28";
          selection: "official" | "search";
          rules: RuleRef[];
      }
    | {
          kind: "cache";
          restore: boolean;
          save?: { stage: "main" | "post"; condition: string; rules: RuleRef[] };
          rules: RuleRef[];
      };

export type ActionModel = {
    action: string; // lower-case owner/repo[/path]
    version: string; // "v4.4.0", "v4 line"
    provenance: "official" | "third-party";
    manifest: string; // the action.yml it declares its inputs and outputs in (inputs with no behaviour rule rest on it)
    revisions: Revision[]; // exact SHAs this model is verified for
    tags: string[]; // exact release tags verified to point at one of `revisions`
    major?: string; // "v4": applies to @v4 (a mutable tag) with the facts this model asserts
    inputs: InputModel[];
    outputs: OutputModel[];
    transfers: Transfer[];
    effects: Effect[];
    lifecycle: { main: true; post?: { if: string; rules: RuleRef[] } };
    embedded?: Embedded;
    resource?: ResourceModel;
    unknown: { what: string; rules: RuleRef[] }[]; // explicit unmodelled effects (service calls, server-side matching)
    limitations: string[];
};

export type ActionResolution =
    | { resolution: "native" } // `./…`: a local action, analysed by the GitHub Actions pass itself
    | { resolution: "opaque"; reason: string; known?: string } // `known`: the action is modelled, the ref is not
    | {
          resolution: "summary";
          model: ActionModel;
          version: string;
          match: Match;
          /** definite: the ref names a verified commit or a line model's stable facts; possible: a major tag of a model
           * verified at one commit only (the tag may point elsewhere, NV1). */
          certainty: "definite" | "possible";
          mutable: boolean; // the ref is a tag, which can be moved (NV1)
          rules: RuleRef[];
      };

// Shorthands for the model tables.
export const input = (
    name: string,
    role: InputRole,
    does: string,
    rules: RuleRef[],
    extra: { default?: string; possible?: true; fallback?: string } = {}
): InputModel => ({ name, role, does, rules, ...extra });
/** A major-line model's inputs: action.yml defaults only where the line's research states them for every tag. */
export const lineDefaults = (inputs: InputModel[], keep: string[]): InputModel[] =>
    inputs.map(({ default: d, ...i }) => (keep.includes(i.name) && d !== undefined ? { ...i, default: d } : i));
export const output = (
    name: string,
    value: OutputValue,
    does: string,
    rules: RuleRef[],
    possible?: true
): OutputModel => ({ name, value, does, rules, ...(possible ? { possible } : {}) });
