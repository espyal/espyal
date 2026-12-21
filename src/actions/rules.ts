// The rules of the Phase 7 primary-source notes (espyal-docs: Phase 7 action sources), by id: a neutral one-line
// statement and the citation it rests on (`repo@commit:path:lines`, or a pinned docs file). Models cite these ids; the
// ActionModel node lists the ids and citations of the rules its model cites.
import type { Source } from "./types.js";

const RUNNER = "actions/runner@b48fb97";
const GS = "actions/github-script@3a2844b";
const CO = "actions/checkout@11d5960"; // v4.4.0; v4.2.2 = @11bd719 (same lines unless noted)
const UA = "actions/upload-artifact@cf430e0";
const DA = "actions/download-artifact@9000827";
const DW = "dawidd6/action-download-artifact";
const CA = "actions/cache@55cc834";
const WS = "github/docs@51b65b0:content/actions/reference/workflows-and-actions/workflow-syntax.md";
const MS = "github/docs@8daeb6d:content/actions/reference/workflows-and-actions/metadata-syntax.md";
const DC = "github/docs@62dbf41:content/actions/reference/workflows-and-actions/dependency-caching.md";

const rules: [string, string, string][] = [
    // Runner
    [
        "R1",
        "with: values are evaluated as templates before the action runs; the action sees the substituted strings",
        `${RUNNER}:src/Runner.Worker/ActionRunner.cs:172-185`,
    ],
    [
        "R2",
        "a missing input gets its action.yml default, evaluated in the input-default context (github, strategy, matrix, job, runner, hashFiles)",
        `${RUNNER}:src/Runner.Worker/ActionRunner.cs:206-218; ActionManifestManager.cs:273-285`,
    ],
    [
        "R3",
        "inputs reach node actions as INPUT_<NAME> (upper-cased, spaces to _, hyphens kept)",
        `${RUNNER}:src/Runner.Worker/Handlers/Handler.cs:175-187`,
    ],
    [
        "R4",
        "with: keys the action does not declare only produce a warning and are still passed",
        `${RUNNER}:src/Runner.Worker/ActionRunner.cs:221-236`,
    ],
    [
        "R5",
        "required: true is not enforced by the runner",
        `${MS} (inputs.<input_id>.required); ${RUNNER}:src/Runner.Worker/ActionRunner.cs:204-232`,
    ],
    [
        "R6",
        "runs.post-if defaults to always(); status functions in it evaluate against the job's status",
        `${RUNNER}:src/Runner.Worker/ActionManifestManager.cs:462-484; ${MS}:214-224`,
    ],
    [
        "R7",
        "a post step is registered when its main step runs, with the post-if condition",
        `${RUNNER}:src/Runner.Worker/ActionRunner.cs:111-137`,
    ],
    [
        "R8",
        "post steps run after all main steps in reverse registration order",
        `${RUNNER}:src/Runner.Worker/ExecutionContext.cs:68,222,369; StepsRunner.cs:71-74`,
    ],
    [
        "R9",
        "a node action's working directory is github.workspace, so relative paths are workspace-relative",
        `${RUNNER}:src/Runner.Worker/Handlers/NodeScriptActionHandler.cs:121-124,167`,
    ],
    [
        "R10",
        "${{ }} in a with: value is substituted before the action sees it; in a github-script script it becomes JavaScript source",
        `${GS}:README.md:106-114`,
    ],
    [
        "R11",
        "the bundled @actions/core writes GITHUB_OUTPUT, GITHUB_ENV, GITHUB_PATH and GITHUB_STATE file-command records",
        `${GS}:dist/index.js:167-176,189-199,267-275,401-407,479-505`,
    ],
    [
        "RV1",
        "a pinned SHA is modelled exactly; a major tag only with the facts stable across its line; other refs are not modelled",
        `${WS}:701-703 (jobs.<job_id>.steps[*].uses); Phase 7 action sources, version policy`,
    ],
    // github-script
    [
        "GS1",
        "script is the body of an async function created with the Function constructor (sloppy mode, global scope)",
        `${GS}:src/async-function.ts:7,22-28`,
    ],
    [
        "GS2",
        "v9 wrapper parameters, in order: require, __original_require__, github, octokit, getOctokit, context, core, exec, glob, io",
        `${GS}:src/main.ts:74-88`,
    ],
    [
        "GS3",
        "require resolves ./ ids against the workspace and other ids from the workspace's node_modules; require.resolve is undefined",
        `${GS}:src/wrap-require.ts:3-25`,
    ],
    [
        "GS4",
        "github is an authenticated Octokit client built from the github-token input",
        `${GS}:src/main.ts:28,46-60`,
    ],
    [
        "GS5",
        "the script's return value becomes output result: JSON.stringify (json, default) or String (string); no return gives '' (json) or 'undefined' (string)",
        `${GS}:src/main.ts:90-106`,
    ],
    [
        "GS6",
        "context is the @actions/github Context: event payload from GITHUB_EVENT_PATH, other fields from GITHUB_* variables",
        `${GS}:dist/index.js:60512-60558`,
    ],
    [
        "GS7",
        "core, exec, glob, io are the bundled toolkit; core.setOutput in a script creates further step outputs",
        `${GS}:src/main.ts:81-85`,
    ],
    [
        "GS8",
        "the script value is the post-substitution string; values passed through env: are read as data",
        `${GS}:README.md:106-130`,
    ],
    ["GS9", "a thrown error or unhandled rejection fails the step", `${GS}:src/main.ts:15-16,110-113`],
    [
        "GS10",
        "debug: true logs the client's requests; the default follows runner.debug",
        `${GS}:action.yml:15-17; src/main.ts:29,47`,
    ],
    [
        "GS11",
        "v9: require('@actions/github') fails; a top-level const/let getOctokit is a syntax error",
        `${GS}:README.md:55-70`,
    ],
    [
        "GS12",
        "the script runs in the action's own Node 24 process with Node globals available",
        `${GS}:src/async-function.ts:7,22-28`,
    ],
    ["GS13", "module, exports, __filename and __dirname are not in scope", `${GS}:src/async-function.ts:26`],
    ["GS14", "the function is called without a receiver", `${GS}:src/async-function.ts:27`],
    [
        "GS15",
        "require is a Proxy over the bundle's require: ./ ids resolve with path.resolve against the workspace",
        `${GS}:src/wrap-require.ts:3-25`,
    ],
    [
        "GS16",
        "__original_require__ is the bundle's unwrapped require; relative ids resolve against the action's dist directory",
        `${GS}:src/main.ts:77`,
    ],
    ["GS17", "await import() of an absolute path loads ES modules", `${GS}:README.md:470-493`],
    [
        "GS-VER",
        "github-script majors differ in their wrapper parameters; only the verified version is modelled",
        `${GS}:src/main.ts (per tag)`,
    ],
    // checkout
    [
        "CO1",
        "the destination is path.resolve(GITHUB_WORKSPACE, path || '.') and must stay under the workspace",
        `${CO}:src/input-helper.ts:13-19,40-53`,
    ],
    [
        "CO2",
        "empty ref for the workflow repository checks out GITHUB_REF / GITHUB_SHA; a 40-hex ref is a commit; empty ref elsewhere is the default branch",
        `${CO}:src/input-helper.ts:56-95`,
    ],
    [
        "CO3",
        "an existing directory is cleaned or emptied, a missing one created",
        `${CO}:src/git-source-provider.ts:25-35,66-75; src/git-directory-helper.ts:9-125`,
    ],
    [
        "CO4",
        "the token is written as an http extraheader into <path>/.git/config",
        `${CO}:src/git-auth-helper.ts:56-82,205-319`,
    ],
    [
        "CO5",
        "with persist-credentials (default true) the credentials stay in .git/config for later steps until the post step",
        `${CO}:src/git-source-provider.ts:277-287`,
    ],
    [
        "CO6",
        "the post step removes the credentials, never the checked-out tree",
        `${CO}:src/main.ts:32-47; src/git-auth-helper.ts:321-350`,
    ],
    ["CO7", "safe.directory is added to a temporary global git config only", `${CO}:src/git-source-provider.ts:46-63`],
    [
        "CO8",
        "outputs: ref is the resolved ref ('' for a 40-hex SHA input), commit is the checked-out commit SHA",
        `${CO}:src/main.ts:22; src/git-source-provider.ts:261-265`,
    ],
    [
        "CO9",
        "runner state: GITHUB_OUTPUT (ref, commit) and GITHUB_STATE only; no exportVariable or addPath",
        `${CO}:src/main.ts:14-25; src/state-helper.ts:28-60`,
    ],
    [
        "CO10",
        "v4.4.0: a non-default checkout of a fork's pull request code under pull_request_target / workflow_run throws unless allow-unsafe-pr-checkout",
        `${CO}:src/input-helper.ts:182-200; src/unsafe-pr-checkout-helper.ts:13-82`,
    ],
    [
        "CO11",
        "v4.4.0: credential cleanup also removes checkout@v6-style includeIf entries",
        `${CO}:src/git-auth-helper.ts:348-370`,
    ],
    [
        "CO-V4",
        "inputs and outputs across the v4.x tags of actions/checkout",
        "actions/checkout action.yml at every v4.x tag",
    ],
    // upload-artifact
    [
        "UA1",
        "path is globbed relative to the workspace; only files are uploaded; hidden files excluded unless include-hidden-files",
        `${UA}:src/shared/search.ts:14-21,82-123`,
    ],
    [
        "UA2",
        "the artifact root is the least common ancestor of the search paths (a single literal file: its directory)",
        `${UA}:src/shared/search.ts:32-80,125-157`,
    ],
    ["UA3", "no files found: warn (no artifact), error (fails) or ignore", `${UA}:src/upload/upload-artifact.ts:31-52`],
    [
        "UA4",
        "overwrite: true deletes a same-named artifact first; otherwise an existing name fails",
        `${UA}:src/upload/upload-artifact.ts:11-23,68-70`,
    ],
    [
        "UA5",
        "archive: false uploads exactly one file, named after the file",
        `${UA}:src/upload/upload-artifact.ts:60-66,81-83`,
    ],
    [
        "UA6",
        "outputs artifact-id, artifact-url and artifact-digest are set after a successful upload from the service's answer",
        `${UA}:src/shared/upload-artifact.ts:11-28`,
    ],
    [
        "UA7",
        "the artifact belongs to the workflow run; other jobs, and other runs with a token, can download it",
        `${UA}:README.md:346-360,458,464`,
    ],
    ["UA8", "hidden files are excluded by default from v4.4.0 on", `${UA}:README.md:432-451`],
    [
        "UA9",
        "runner state: GITHUB_OUTPUT only; no workspace files are written",
        `${UA}:src/upload/upload-artifact.ts; src/shared/upload-artifact.ts`,
    ],
    [
        "UA-V4",
        "inputs and outputs across the v4.x tags of actions/upload-artifact",
        "actions/upload-artifact action.yml at every v4.x tag",
    ],
    // download-artifact
    [
        "DA1",
        "the destination is path.resolve(path || GITHUB_WORKSPACE), with a leading ~ expanded",
        `${DA}:src/download-artifact.ts:45-51,62`,
    ],
    [
        "DA2",
        "name selects one artifact (missing: fails); artifact-ids or pattern filter the run's artifacts; otherwise all",
        `${DA}:src/download-artifact.ts:53-58,85-174`,
    ],
    [
        "DA3",
        "files go to the destination itself with name, merge-multiple or a single match, else to <destination>/<artifact name>",
        `${DA}:src/download-artifact.ts:185-198`,
    ],
    [
        "DA4",
        "digest mismatches fail the step by default, after the files are written",
        `${DA}:src/download-artifact.ts:195,201-242`,
    ],
    [
        "DA5",
        "repository and run-id apply only with a non-empty github-token; otherwise the current run",
        `${DA}:src/download-artifact.ts:65-80`,
    ],
    [
        "DA6",
        "output download-path is the resolved destination; runner state: GITHUB_OUTPUT only",
        `${DA}:src/download-artifact.ts:245`,
    ],
    [
        "DA7",
        "artifacts download in parallel chunks; any error fails the step",
        `${DA}:src/download-artifact.ts:9,200,249-251`,
    ],
    // dawidd6/action-download-artifact
    [
        "DW1",
        "the source run is run_id or the first run matching workflow, branch, event, commit / pr and workflow_conclusion",
        `${DW}@a92c7ae:main.js:48-187; @bf251b5:main.js:60-174; @246dbf4:main.js:105-150`,
    ],
    [
        "DW2",
        "v6 and v28 skip runs from other repositories unless allow_forks (search only); v2.27.0 has no such filter",
        `${DW}@a92c7ae:main.js:157-160; @bf251b5:main.js:134-137`,
    ],
    [
        "DW3",
        "no run found: the step exits per if_no_artifact_found, or (no conclusion filter) falls back per version",
        `${DW}@a92c7ae:main.js:189-195; @bf251b5:main.js:176-186`,
    ],
    [
        "DW4",
        "pr, commit, branch, (v28: ref,) run_id are mutually exclusive",
        `${DW}@a92c7ae:main.js:61-94; @bf251b5:main.js:69-83`,
    ],
    [
        "DW5",
        "name matches exactly, or with name_is_regexp as an unanchored regular expression; no name takes all artifacts",
        `${DW}@a92c7ae:main.js:42,203-214; @bf251b5:main.js:195-210`,
    ],
    [
        "DW6",
        "files go to path (default ./, workspace-relative) or path/<artifact name>, per version",
        `${DW}@a92c7ae:main.js:253-351; @bf251b5:main.js:263-284; @246dbf4:main.js:243-262`,
    ],
    [
        "DW7",
        "outputs: artifacts (JSON list of the matched artifacts), found_artifact, error_message (v6, v2.27.0: dry_run)",
        `${DW}@a92c7ae:main.js:218-236,364-376; @bf251b5:main.js:212-238,286-307`,
    ],
    [
        "DW8",
        "v6 and v2.27.0 read dry_run as a string: any non-empty value skips the download",
        `${DW}@bf251b5:main.js:52,214; @246dbf4:main.js:41`,
    ],
    [
        "DW9",
        "expired artifacts: v6 stops per if_no_artifact_found; v28 skips them",
        `${DW}@bf251b5:main.js:255-261; @a92c7ae:main.js:245-251`,
    ],
    ["DW10", "the files come from another workflow run chosen at run time by a service search", `${DW} DW1-DW3`],
    // cache
    [
        "CA1",
        "restore needs a non-empty GITHUB_REF; an unavailable service sets cache-hit=false",
        `${CA}:src/restoreImpl.ts:17-30`,
    ],
    [
        "CA2",
        "lookup order is key, then restore-keys, matched exactly then as prefixes by the service",
        `${CA}:dist/restore/index.js:94322,94462-94483; ${DC}:170-174,208-226`,
    ],
    [
        "CA3",
        "cache-hit is 'true' only for an exact (case-insensitive) primary-key match, 'false' for a partial match, unset on a miss",
        `${CA}:src/restoreImpl.ts:53-55,74-79; src/utils/actionUtils.ts:19-26`,
    ],
    [
        "CA4",
        "fail-on-cache-miss fails the step on a miss; lookup-only does not download",
        `${CA}:src/restoreImpl.ts:42-61,80-84`,
    ],
    [
        "CA5",
        "the combined action keeps keys in GITHUB_STATE; cache/restore outputs cache-primary-key (the key) and cache-matched-key (on a hit)",
        `${CA}:src/stateProvider.ts:30-46; src/restoreImpl.ts:33,72,111-121`,
    ],
    [
        "CA6",
        "the combined action's post step saves under the primary key when the job succeeded and the hit was not exact",
        `${CA}:action.yml:43-44; src/saveImpl.ts:35-77`,
    ],
    ["CA7", "cache/save always attempts to save key and path", `${CA}:save/action.yml:4-21; src/saveImpl.ts:81-108`],
    [
        "CA8",
        "save-always has no effect at v6.1.0 (post-if is success())",
        `${CA}:src/constants.ts:1-9; action.yml:29-36,44`,
    ],
    [
        "CA9",
        "paths are stored relative to the workspace; restore overwrites the files there",
        `${CA}:dist/restore/index.js:43308-43335,94077-94131`,
    ],
    [
        "CA10",
        "the cache version hashes the path patterns, compression method and platform; restore matches only the same version",
        `${CA}:dist/restore/index.js:43278,43408-43423; ${DC}:172`,
    ],
    [
        "CA11",
        "restore sees caches of the current ref, the default branch and (pull requests) the base branch",
        `${DC}:240-247`,
    ],
    [
        "CA12",
        "some triggers get read-only cache access in the default branch scope; a save there only warns",
        `${DC}:264-282`,
    ],
    ["CA13", "the cache-mode workflow key is not read by the v6.1.0 bundles", `${DC}:287-341`],
    ["CA14", "entries unused for 7 days are evicted; 10 GB per repository by default", `${DC}:359`],
    ["CA15", "caches of a base branch are readable by pull request runs", `${DC}:69,347`],
    // what could not be verified
    [
        "NV1",
        "which commit a mutable tag pointed at when a run happened is not known statically",
        "Phase 7 action sources §7",
    ],
    [
        "NV2",
        "artifact service behaviour (immutability, limits, permissions) is known from documentation only",
        "Phase 7 action sources §7",
    ],
    ["NV3", "cache service matching and scoping are known from documentation only", "Phase 7 action sources §7"],
    ["NV4", "the cache compression method depends on the runner image", "Phase 7 action sources §7"],
    ["NV5", "whether a post step is skipped when its main step was skipped is inferred", "Phase 7 action sources §7"],
    ["NV6", "the alternate template evaluator path was not traced", "Phase 7 action sources §7"],
    ["NV7", "the dawidd6 v2.27.0 fallback service may no longer answer", "Phase 7 action sources §7"],
    [
        "NV8",
        "dawidd6 v6 / v2.27.0 take runs in service order, so which run is chosen is not determined",
        "Phase 7 action sources §7",
    ],
    ["NV9", "event payload shapes are documented elsewhere and not re-verified", "Phase 7 action sources §7"],
    ["NV10", "two documentation pages were read as rendered, not pinned", "Phase 7 action sources §7"],
    ["NV11", "artifact-url on GHES / GHE.com is not evaluated", "Phase 7 action sources §7"],
    [
        "NV12",
        "toolkit versions are pinned by package.json at a commit, not by the published tarball",
        "Phase 7 action sources, Supplement S4",
    ],
    ["NV13", "the script's scope and receiver are ECMAScript semantics", "Phase 7 action sources, Supplement S4"],
    [
        "NV14",
        "download-artifact v4.0.0's bundled artifact client was not compared with later v4 tags",
        "Phase 7 action sources, Supplement S4",
    ],
    // Supplement: the v4 lines and the bundled toolkit
    [
        "S1.1",
        "actions/download-artifact v4 line: DA1, DA2 (name / no name), DA5, DA6 hold at every tag; destination is path with name or merge-multiple, else path/<artifact name>",
        "actions/download-artifact@7a1cd32 (v4.0.0) .. @d3f86a1 (v4.3.0):src/download-artifact.ts",
    ],
    [
        "S1.2",
        "actions/cache v4 line: CA1-CA10 and CA12 hold at every tag; post-if is success() from v4.1.0 (v4.0.x also reads a workflow_dispatch input save-always)",
        "actions/cache@13aacd8 (v4.0.0) .. @0057852 (v4.3.0):action.yml, src/*.ts",
    ],
    [
        "S1.3",
        "actions/upload-artifact v4 line: UA1 (hidden files excluded from v4.4.0), UA2, UA3, UA7 at every tag; overwrite from v4.2.0; artifact-url from v4.1.0; artifact-digest from v4.5.0",
        "actions/upload-artifact@c7d193f (v4.0.0) .. @ea165f8 (v4.6.2):action.yml, src/",
    ],
    [
        "S1.4",
        "actions/checkout v4 line: CO1-CO7 and CO9 at every tag; outputs from v4.2.0; filter from v4.1.0; ssh-user from v4.1.3; allow-unsafe-pr-checkout v4.4.0 only",
        "actions/checkout@1e31de5 (v4.0.0) .. @11d5960 (v4.4.0):action.yml, src/",
    ],
    [
        "S2.1",
        "@actions/core 1.10.1 (bundled in github-script v9.0.0) behaves as 3.1.0 for every modelled function",
        "actions/toolkit@c5c7865 vs @01538f2:packages/core/src",
    ],
    [
        "S2.2",
        "@actions/github 9.1.0 context lacks refName and refType; otherwise as 9.1.1",
        "actions/toolkit@e4598e3 vs @01538f2:packages/github/src/context.ts",
    ],
    [
        "S2.3",
        "@actions/exec 1.1.1 exec / getExecOutput behave as 3.0.0",
        "actions/toolkit@b820a0f vs @01538f2:packages/exec/src",
    ],
    [
        "S2-CORE",
        "the Phase 6 @actions/core models apply to github-script v9.0.0's bundled core",
        "Phase 7 action sources, Supplement S2.1",
    ],
];

/** Every rule a model may cite, by id. */
export const RULES: ReadonlyMap<string, Source> = new Map(rules.map(([id, text, cite]) => [id, { id, text, cite }]));
