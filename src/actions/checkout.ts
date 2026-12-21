// actions/checkout: v4.4.0 and v4.2.2 by commit, and the v4 line (S1.4: only facts stable across every v4.x tag).
import { input, lineDefaults, output, type ActionModel, type Effect, type InputModel } from "./types.js";

const V4 = ["CO-V4"];

function inputs(line: boolean, unsafeGuard: boolean): InputModel[] {
    const p = line ? ({ possible: true } as const) : {};
    return [
        input("repository", "selector", "the repository to fetch (owner/repo)", ["CO2"], {
            default: "${{ github.repository }}",
        }),
        input("ref", "selector", "the branch, tag or SHA to fetch", ["CO2"], {
            fallback: "the event's ref for the workflow repository, else the repository's default branch",
        }),
        input("token", "credential", "authenticates the fetch; written into <path>/.git/config", ["CO4", "CO5"], {
            default: "${{ github.token }}",
        }),
        input("ssh-key", "credential", "authenticates the fetch over SSH; key file under RUNNER_TEMP", ["CO4"]),
        input("ssh-known-hosts", "parameter", "additional SSH known hosts", ["CO4"]),
        input("ssh-strict", "parameter", "strict SSH host key checking", V4, { default: "true" }),
        input("ssh-user", "parameter", "SSH user", V4, { default: "git", ...(line ? { possible: true } : {}) }),
        input(
            "persist-credentials",
            "parameter",
            "keeps the credentials in <path>/.git/config for later steps",
            ["CO5"],
            {
                default: "true",
            }
        ),
        input("path", "destination", "directory under the workspace to check out into", ["CO1"], {
            fallback: "the workspace root",
        }),
        input("clean", "parameter", "cleans an existing repository at the path before fetching", ["CO3"], {
            default: "true",
        }),
        input("filter", "parameter", "partial clone filter", V4, { default: "null", ...p }),
        input("sparse-checkout", "parameter", "sparse checkout patterns", V4, { default: "null" }),
        input("sparse-checkout-cone-mode", "parameter", "sparse checkout cone mode", V4, { default: "true" }),
        input("fetch-depth", "parameter", "commits to fetch (0: all history)", V4, { default: "1" }),
        input("fetch-tags", "parameter", "fetch tags", V4, { default: "false" }),
        input("show-progress", "parameter", "show fetch progress", V4, { default: "true" }),
        input("lfs", "parameter", "download Git LFS files", V4, { default: "false" }),
        input("submodules", "parameter", "check out submodules (true / recursive)", V4, { default: "false" }),
        input("set-safe-directory", "parameter", "adds the path as safe.directory to a temporary git config", ["CO7"], {
            default: "true",
        }),
        input("github-server-url", "parameter", "server to fetch from and configure credentials for", ["CO4"]),
        ...(unsafeGuard
            ? [
                  input(
                      "allow-unsafe-pr-checkout",
                      "parameter",
                      "disables the guard against checking out fork pull request code under pull_request_target / workflow_run",
                      ["CO10"],
                      { default: "false", ...p }
                  ),
              ]
            : []),
    ];
}

const EFFECTS: Effect[] = [
    {
        op: "write",
        resource: "workspace-files",
        stage: "main",
        what: "the repository's files at the fetched revision, under the destination path (existing contents cleaned or removed)",
        inputs: ["repository", "ref", "path", "clean"],
        rules: ["CO1", "CO2", "CO3"],
    },
    {
        op: "write",
        resource: "git-config",
        stage: "main",
        what: "<path>/.git/config receives the token as an http extraheader; kept for later steps when persist-credentials",
        inputs: ["token", "persist-credentials", "path"],
        rules: ["CO4", "CO5"],
    },
    {
        op: "write",
        resource: "temp-files",
        stage: "main",
        what: "SSH key and known hosts under RUNNER_TEMP when ssh-key is set; a temporary global git config",
        inputs: ["ssh-key", "ssh-known-hosts", "set-safe-directory"],
        rules: ["CO4", "CO7"],
    },
    {
        op: "delete",
        resource: "git-config",
        stage: "post",
        what: "removes the credentials from <path>/.git/config (never the checked-out tree)",
        rules: ["CO6"],
    },
    {
        op: "write",
        resource: "runner-file",
        stage: "main",
        what: "GITHUB_OUTPUT (ref, commit) and GITHUB_STATE records; no GITHUB_ENV or GITHUB_PATH",
        rules: ["CO9"],
    },
];

function model(version: string, sha: string | null, line: boolean): ActionModel {
    const guard = version !== "v4.2.2";
    const p = line ? (true as const) : undefined;
    return {
        action: "actions/checkout",
        version,
        provenance: "official",
        manifest: line
            ? "actions/checkout action.yml at every v4.x tag (S1.4)"
            : `actions/checkout@${sha!.slice(0, 7)}:action.yml`,
        revisions: sha ? [{ sha, tag: version }] : [],
        tags: sha ? [version] : [],
        major: line ? "v4" : undefined,
        inputs: line ? lineDefaults(inputs(line, guard), ["persist-credentials"]) : inputs(line, guard),
        outputs: [
            output(
                "ref",
                "input",
                "the resolved ref: the ref input when it is not a 40-hex SHA ('' for a SHA); with no ref input, the event's ref or the repository's default branch",
                ["CO8", "CO2", ...(line ? ["S1.4"] : [])],
                p
            ),
            output("commit", "platform", "the SHA of the checked-out commit", ["CO8", ...(line ? ["S1.4"] : [])], p),
        ],
        transfers: [{ from: "ref", to: "ref", kind: "transform", certainty: "possible", rules: ["CO8", "CO2"] }],
        effects: EFFECTS,
        lifecycle: { main: true, post: { if: "always()", rules: ["R6", "CO6"] } },
        resource: { kind: "checkout", rules: ["CO1", "CO2", "CO4", "CO5", "CO6", ...(line ? ["S1.4"] : [])] },
        unknown: [
            {
                what: "fetching from the git server; the default branch of another repository is resolved by an API call",
                rules: ["CO2"],
            },
        ],
        limitations: [
            ...(line
                ? [
                      "v4 is a mutable tag (NV1): outputs exist from v4.2.0, the CO10 guard only at v4.4.0, the extra credential cleanup from v4.3.1 (S1.4)",
                  ]
                : []),
            ...(version === "v4.4.0" ? ["the CO10 guard may make a checkout of fork pull request code fail"] : []),
        ],
    };
}

export const CHECKOUT: ActionModel[] = [
    model("v4.4.0", "11d5960a326750d5838078e36cf38b85af677262", false),
    model("v4.2.2", "11bd71901bbe5b1630ceea73d27597364c9af683", false),
    model("v4 line", null, true),
];
