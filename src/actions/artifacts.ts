// Artifact actions: actions/upload-artifact v7.0.2 and the v4 line (S1.3), actions/download-artifact v8.0.2 and the v4
// line (S1.1), and the third-party dawidd6/action-download-artifact at three commits.
import { input, lineDefaults, output, type ActionModel, type InputModel } from "./types.js";

const UPLOAD_EFFECTS = (hidden: string): ActionModel["effects"] => [
    {
        op: "read",
        resource: "workspace-files",
        stage: "main",
        what: `the files matching path (workspace-relative globs, directories expanded, ${hidden})`,
        inputs: ["path", "include-hidden-files"],
        rules: ["UA1", "UA2", "R9"],
    },
    {
        op: "write",
        resource: "artifact",
        stage: "main",
        what: "an artifact of the workflow run named name, holding those files relative to their common root; none when no file matches and if-no-files-found is warn or ignore",
        inputs: ["name", "path", "if-no-files-found", "overwrite"],
        rules: ["UA2", "UA3", "UA4", "UA7"],
    },
    { op: "write", resource: "runner-file", stage: "main", what: "GITHUB_OUTPUT records only", rules: ["UA9"] },
];

function upload(line: boolean): ActionModel {
    const p = line ? ({ possible: true } as const) : {};
    const lr = line ? ["S1.3"] : [];
    const inputs: InputModel[] = [
        input("name", "destination", "name of the artifact written", ["UA7"], { default: "artifact" }),
        input("path", "selector", "files to upload (globs, ! excludes)", ["UA1", "UA2"]),
        input("if-no-files-found", "parameter", "warn, error or ignore when no file matches", ["UA3"], {
            default: "warn",
        }),
        input("retention-days", "parameter", "days the artifact is kept", ["UA7"]),
        input("compression-level", "parameter", "zlib compression level 0-9", [], { default: "6" }),
        input("overwrite", "parameter", "deletes a same-named artifact first", ["UA4", ...lr], {
            default: "false",
            ...p,
        }),
        input("include-hidden-files", "parameter", "includes hidden files", ["UA1", "UA8", ...lr], {
            default: "false",
            ...p,
        }),
    ];
    if (!line)
        inputs.push(
            input("archive", "parameter", "uploads one file as-is, named after it", ["UA5"], { default: "true" })
        );
    return {
        action: "actions/upload-artifact",
        version: line ? "v4 line" : "v7.0.2",
        provenance: "official",
        manifest: line
            ? "actions/upload-artifact action.yml at every v4.x tag (S1.3)"
            : "actions/upload-artifact@cf430e0:action.yml:4-75",
        revisions: line ? [] : [{ sha: "cf430e030ddbb5b0abf93d22962f4752f3646cd9", tag: "v7.0.2" }],
        tags: line ? [] : ["v7.0.2"],
        major: line ? "v4" : "v7",
        inputs: line ? lineDefaults(inputs, []) : inputs,
        outputs: [
            output("artifact-id", "platform", "id the artifact service gave the upload", ["UA6", ...lr]),
            output(
                "artifact-url",
                "platform",
                "URL of the artifact in the workflow run",
                ["UA6", ...lr],
                line || undefined
            ),
            output("artifact-digest", "platform", "SHA-256 digest of the artifact", ["UA6", ...lr], line || undefined),
        ],
        transfers: [],
        effects: UPLOAD_EFFECTS(
            line ? "hidden files excluded from v4.4.0 on (S1.3)" : "hidden files excluded unless include-hidden-files"
        ),
        lifecycle: { main: true },
        resource: line
            ? { kind: "upload", hiddenFiles: "line", rules: ["UA1", "UA2", "UA7", "S1.3"] }
            : { kind: "upload", defaultName: "artifact", hiddenFiles: "excluded", rules: ["UA1", "UA2", "UA7", "UA8"] },
        unknown: [{ what: "the artifact service (immutability, limits, retention)", rules: ["NV2"] }],
        limitations: line
            ? [
                  "v4 is a mutable tag (NV1): overwrite from v4.2.0, include-hidden-files from v4.4.0, artifact-url from v4.1.0, artifact-digest from v4.5.0 (S1.3)",
              ]
            : ["the v7 major tag is verified at v7.0.2 (cf430e0) only; the tag may move (NV1)"],
    };
}

function download(line: boolean): ActionModel {
    const p = line ? ({ possible: true } as const) : {};
    const lr = line ? ["S1.1"] : [];
    const inputs: InputModel[] = [
        input("name", "selector", "the one artifact to download (missing: the step fails)", ["DA2"]),
        input("artifact-ids", "selector", "ids of the artifacts to download", ["DA2", ...lr], p),
        input("path", "destination", "destination directory (~ expanded)", ["DA1"], { fallback: "the workspace" }),
        input("pattern", "selector", "glob over artifact names, when name is not set", ["DA2", ...lr], p),
        input("merge-multiple", "parameter", "downloads every artifact into path itself", ["DA3", ...lr], {
            default: "false",
            ...p,
        }),
        input("github-token", "credential", "enables downloads from another repository or run", ["DA5"]),
        input("repository", "selector", "repository to download from (with github-token only)", ["DA5"], {
            default: "${{ github.repository }}",
        }),
        input("run-id", "selector", "workflow run to download from (with github-token only)", ["DA5"], {
            default: "${{ github.run_id }}",
        }),
    ];
    if (!line)
        inputs.push(
            input("skip-decompress", "parameter", "keeps the downloaded archive as-is", [], { default: "false" }),
            input("digest-mismatch", "parameter", "ignore, info, warn or error on a digest mismatch", ["DA4"], {
                default: "error",
            })
        );
    return {
        action: "actions/download-artifact",
        version: line ? "v4 line" : "v8.0.2",
        provenance: "official",
        manifest: line
            ? "actions/download-artifact action.yml at every v4.x tag (S1.1)"
            : "actions/download-artifact@9000827:action.yml:4-53",
        revisions: line ? [] : [{ sha: "9000827ccba6bdab643e8b6fd33ac0654aef8333", tag: "v8.0.2" }],
        tags: line ? [] : ["v8.0.2"],
        major: line ? "v4" : "v8",
        inputs: line ? lineDefaults(inputs, ["repository", "run-id"]) : inputs,
        outputs: [output("download-path", "input", "the resolved destination directory", ["DA6", "DA1", ...lr])],
        transfers: [
            { from: "path", to: "download-path", kind: "transform", certainty: "definite", rules: ["DA1", "DA6"] },
        ],
        effects: [
            {
                op: "read",
                resource: "artifact",
                stage: "main",
                what: "the selected artifacts of this run, or (with github-token) of repository / run-id",
                inputs: ["name", "artifact-ids", "pattern", "github-token", "repository", "run-id"],
                rules: ["DA2", "DA5", ...lr],
            },
            {
                op: "write",
                resource: "files",
                stage: "main",
                what: line
                    ? "the artifacts' files under path (with name or merge-multiple), else under path/<artifact name> (S1.1)"
                    : "the artifacts' files under path (with name, merge-multiple or a single match), else under path/<artifact name>",
                inputs: ["path", "name", "merge-multiple"],
                rules: ["DA1", "DA3", ...lr],
            },
            { op: "write", resource: "runner-file", stage: "main", what: "GITHUB_OUTPUT records only", rules: ["DA6"] },
        ],
        lifecycle: { main: true },
        resource: {
            kind: "download",
            layout: line ? "v4" : "v8",
            selection: "official",
            rules: ["DA1", "DA2", "DA3", "DA5", ...lr],
        },
        unknown: [{ what: "the artifact service (lookup, permissions, retention)", rules: ["NV2"] }],
        limitations: line
            ? [
                  "v4 is a mutable tag (NV1): pattern and merge-multiple from v4.1.0, artifact-ids at v4.3.0; digest handling and the empty-run failure differ across the line (S1.1, NV14)",
              ]
            : ["the v8 major tag is verified at v8.0.2 (9000827) only; the tag may move (NV1)"],
    };
}

type Dawidd6 = "v2.27.0" | "v6" | "v28";
function dawidd6(version: Dawidd6, sha: string): ActionModel {
    const v28 = version === "v28";
    const v2 = version === "v2.27.0";
    const run = ["DW1", "DW4"];
    const inputs: InputModel[] = [
        input("github_token", "credential", "authenticates the run and artifact lookups", ["DW1"], {
            default: "${{ github.token }}",
        }),
        input("workflow", "selector", "workflow whose runs are searched (default: the current workflow)", ["DW1"]),
        ...(v2
            ? []
            : [input("workflow_search", "selector", "searches runs of every workflow", ["DW1"], { default: "false" })]),
        input("workflow_conclusion", "selector", "conclusion or status the run must have", ["DW1"], {
            default: "success",
        }),
        input("repo", "selector", "repository whose runs are searched", ["DW1"], {
            default: "${{ github.repository }}",
        }),
        input("pr", "selector", "pull request whose head commit's runs are searched", run),
        input("commit", "selector", "commit whose runs are searched", run),
        input("branch", "selector", "branch whose runs are searched", run),
        ...(v28 ? [input("ref", "selector", "branch, then commit, whose runs are searched", run)] : []),
        input("event", "selector", "event of the runs searched", ["DW1"]),
        input("run_id", "selector", "the run to download from, without a search", run),
        input("run_number", "selector", "run number the run must have", ["DW1"]),
        input("name", "selector", "artifact name (all artifacts when not set)", ["DW5"]),
        input("name_is_regexp", "parameter", "matches name as an unanchored regular expression", ["DW5"], {
            default: "false",
        }),
        input("path", "destination", "destination directory (workspace-relative)", ["DW6", "R9"], { default: "./" }),
        ...(v2
            ? []
            : [
                  input("allow_forks", "selector", "admits runs from other repositories in the search", ["DW2"], {
                      default: "false",
                  }),
              ]),
        input("check_artifacts", "selector", "requires the run to have artifacts", ["DW1"], { default: "false" }),
        input("search_artifacts", "selector", "requires the run to have the named artifact", ["DW1"], {
            default: "false",
        }),
        input("skip_unpack", "parameter", "keeps the downloaded archive", ["DW6"], { default: "false" }),
        input(
            "dry_run",
            "parameter",
            v28 ? "checks for the artifacts without downloading" : "any non-empty value skips the download",
            ["DW8"],
            v28 ? { default: "false" } : {}
        ),
        input("if_no_artifact_found", "parameter", "fail, warn or ignore when nothing is found", ["DW3"], {
            default: "fail",
        }),
        ...(v28
            ? [
                  input("use_unzip", "parameter", "unpacks with the system unzip", ["DW6"], { default: "false" }),
                  input("merge_multiple", "parameter", "merges regexp-matched artifacts into path", ["DW6"], {
                      default: "false",
                  }),
              ]
            : []),
    ];
    return {
        action: "dawidd6/action-download-artifact",
        version,
        provenance: "third-party",
        manifest: `dawidd6/action-download-artifact@${sha.slice(0, 7)}:action.yml`,
        revisions: [{ sha, tag: version }],
        tags: [version],
        inputs,
        outputs: [
            output("error_message", "unknown", "the error message, when an error occurs", ["DW7"]),
            ...(v28 ? [] : [output("dry_run", "platform", "whether a dry run found the artifacts", ["DW7"])]),
            output("found_artifact", "platform", "whether the artifacts were found and downloaded", ["DW7"]),
            output("artifacts", "resource", "JSON list of the matched artifacts of the chosen run", ["DW7"]),
        ],
        transfers: [],
        effects: [
            {
                op: "read",
                resource: "artifact",
                stage: "main",
                what: "artifacts of a run of another (or this) workflow, chosen at run time by a service search",
                inputs: ["workflow", "run_id", "name", "branch", "commit", "pr", "workflow_conclusion", "repo"],
                rules: ["DW1", "DW2", "DW3", "DW5", "DW10"],
            },
            {
                op: "write",
                resource: "files",
                stage: "main",
                what: "the artifacts' files under path or path/<artifact name>",
                inputs: ["path", "name", "name_is_regexp", "skip_unpack"],
                rules: ["DW6"],
            },
            { op: "write", resource: "runner-file", stage: "main", what: "GITHUB_OUTPUT records", rules: ["DW7"] },
        ],
        lifecycle: { main: true },
        resource: {
            kind: "download",
            layout: v28 ? "dawidd6-v28" : "dawidd6",
            selection: "search",
            rules: ["DW1", "DW5", "DW6"],
        },
        unknown: [
            { what: "which run the service search returns", rules: ["DW1", ...(v28 ? [] : ["NV8"])] },
            ...(v2 ? [{ what: "the fallback artifact service of v2.27.0", rules: ["NV7"] }] : []),
        ],
        limitations: [
            ...(v2 ? ["no filter on runs from other repositories (DW2)"] : []),
            "the run is chosen at run time; the files come from that run's upload",
        ],
    };
}

export const ARTIFACTS: ActionModel[] = [
    upload(false),
    upload(true),
    download(false),
    download(true),
    dawidd6("v6", "bf251b5aa9c2f7eeb574a96ee720e24f801b7c11"),
    dawidd6("v28", "a92c7ae74cf1df8810783758581e485ac3aaa309"),
    dawidd6("v2.27.0", "246dbf436b23d7c49e21a7ab8204ca9ecd1fe615"),
];
