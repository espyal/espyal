// actions/github-script: only v9.0.0 is modelled (GS-VER: the v6, v7 and v8 wrappers differ and stay opaque).
import { input, output, type ActionModel } from "./types.js";

const CLIENT = ["GS4", "GS2"];

export const GITHUB_SCRIPT: ActionModel[] = [
    {
        action: "actions/github-script",
        version: "v9.0.0",
        provenance: "official",
        manifest: "actions/github-script@3a2844b:action.yml:7-40",
        revisions: [{ sha: "3a2844b7e9c422d3c10d287c895573f7108da1b3", tag: "v9.0.0" }],
        tags: ["v9.0.0"],
        major: "v9",
        inputs: [
            input("script", "code", "run as the body of an async function, after ${{ }} substitution", [
                "GS1",
                "GS8",
                "R10",
            ]),
            input("github-token", "credential", "authenticates the API client passed as github / octokit", ["GS4"], {
                default: "${{ github.token }}",
            }),
            input("debug", "parameter", "logs the API client's requests", ["GS10"], {
                default: "${{ runner.debug == '1' }}",
            }),
            input("user-agent", "parameter", "user agent of the API client", CLIENT, {
                default: "actions/github-script",
            }),
            input("previews", "parameter", "GraphQL API previews of the API client", CLIENT),
            input("result-encoding", "parameter", "how the script's return value is encoded into result", ["GS5"], {
                default: "json",
            }),
            input("retries", "parameter", "request retries of the API client", CLIENT, { default: "0" }),
            input("retry-exempt-status-codes", "parameter", "status codes not retried", CLIENT, {
                default: "400,401,403,404,422",
            }),
            input("base-url", "parameter", "API base URL of the client, when not empty", CLIENT),
        ],
        outputs: [output("result", "embedded", "the script's return value, encoded per result-encoding", ["GS5"])],
        transfers: [],
        effects: [
            {
                op: "write",
                resource: "runner-file",
                stage: "main",
                what: "GITHUB_OUTPUT result record; records the script writes through core (GITHUB_OUTPUT, GITHUB_ENV, GITHUB_PATH, GITHUB_STATE)",
                inputs: ["script"],
                rules: ["GS5", "GS7", "R11"],
            },
            {
                op: "read",
                resource: "files",
                stage: "main",
                what: "the event payload file (GITHUB_EVENT_PATH), read once when the action starts",
                rules: ["GS6"],
            },
        ],
        lifecycle: { main: true },
        embedded: {
            input: "script",
            language: "javascript",
            form: "async-function-body",
            parameters: [
                { name: "require", binding: "require resolving ./ ids against the workspace (GS3, GS15)" },
                { name: "__original_require__", binding: "the bundle's own require (GS16)" },
                { name: "github", binding: "API client built from github-token (GS4)" },
                { name: "octokit", binding: "the same object as github (GS2)" },
                { name: "getOctokit", binding: "API client factory (GS2)" },
                { name: "context", binding: "@actions/github 9.1.0 Context (GS6, S2.2)" },
                { name: "core", binding: "@actions/core 1.10.1 (GS7, S2.1)" },
                { name: "exec", binding: "@actions/exec 1.1.1 (GS7, S2.3)" },
                { name: "glob", binding: "@actions/glob 0.4.0 (GS7)" },
                { name: "io", binding: "@actions/io 1.1.3 (GS7)" },
            ],
            result: {
                output: "result",
                encodingInput: "result-encoding",
                encodings: {
                    json: "JSON.stringify of the return value; no return value gives ''",
                    string: "String of the return value; no return value gives 'undefined'",
                },
                rules: ["GS5"],
            },
            toolkit: {
                "@actions/core": "1.10.1",
                "@actions/github": "9.1.0",
                "@actions/exec": "1.1.1",
                "@actions/glob": "0.4.0",
                "@actions/io": "1.1.3",
            },
            rules: ["GS1", "GS2", "GS12", "GS13", "GS14", "GS17", "GS11"],
        },
        unknown: [
            { what: "GitHub REST and GraphQL API calls through github / octokit / getOctokit", rules: ["GS4"] },
            { what: "what the script itself does (until its code is analysed)", rules: ["GS1", "GS12"] },
        ],
        limitations: [
            "the v9 major tag is verified at v9.0.0 (3a2844b) only; the tag may move (NV1)",
            "steps may set outputs other than result through core.setOutput (GS7)",
        ],
    },
];
