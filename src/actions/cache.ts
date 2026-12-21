// actions/cache and its save / restore sub-actions: v6.1.0 by commit and the v4 line (S1.2).
import { input, lineDefaults, output, type ActionModel, type Effect, type InputModel } from "./types.js";

type Kind = "cache" | "restore" | "save";

function inputs(kind: Kind, lr: string[]): InputModel[] {
    const r = (rules: string[]) => [...rules, ...lr];
    return [
        input(
            "path",
            "selector",
            "files, directories and globs cached and restored (workspace-relative)",
            r(["CA9", "CA10"])
        ),
        input("key", "selector", "the primary key looked up and saved under", r(["CA2", "CA6", "CA7"])),
        ...(kind === "save"
            ? []
            : [input("restore-keys", "selector", "ordered prefixes looked up after key", r(["CA2"]))]),
        ...(kind === "restore" ? [] : [input("upload-chunk-size", "parameter", "upload chunk size in bytes", [])]),
        input(
            "enableCrossOsArchive",
            "parameter",
            "lets Windows runners share entries with other platforms",
            r(["CA10"]),
            {
                default: "false",
            }
        ),
        ...(kind === "save"
            ? []
            : [
                  input("fail-on-cache-miss", "parameter", "fails the step when no entry matches", r(["CA4"]), {
                      default: "false",
                  }),
                  input("lookup-only", "parameter", "checks for an entry without downloading it", r(["CA4"]), {
                      default: "false",
                  }),
              ]),
        ...(kind === "cache"
            ? [input("save-always", "parameter", "deprecated; not read by the code", r(["CA8"]), { default: "false" })]
            : []),
    ];
}

function effects(kind: Kind, lr: string[]): Effect[] {
    const r = (rules: string[]) => [...rules, ...lr];
    const restore: Effect[] = [
        {
            op: "read",
            resource: "cache",
            stage: "main",
            what: "the entry matching key exactly, else the newest matching a restore-key prefix, in the scopes the service allows",
            inputs: ["key", "restore-keys", "path", "enableCrossOsArchive"],
            rules: r(["CA2", "CA10", "CA11"]),
        },
        {
            op: "write",
            resource: "workspace-files",
            stage: "main",
            what: "the entry's files at their workspace-relative paths (overwriting), unless lookup-only",
            inputs: ["path", "lookup-only"],
            rules: r(["CA9", "CA4"]),
        },
    ];
    const save = (stage: "main" | "post", condition: string, rules: string[]): Effect[] => [
        {
            op: "read",
            resource: "workspace-files",
            stage,
            what: "the files matching path",
            inputs: ["path"],
            condition,
            rules: r(["CA9", ...rules]),
        },
        {
            op: "write",
            resource: "cache",
            stage,
            what: "an entry under the primary key (save errors only warn)",
            inputs: ["key", "path"],
            condition,
            rules: r([...rules, "CA12"]),
        },
    ];
    if (kind === "save") return save("main", "always attempted", ["CA7"]);
    const runner: Effect = {
        op: "write",
        resource: "runner-file",
        stage: "main",
        what:
            kind === "cache"
                ? "GITHUB_OUTPUT cache-hit; GITHUB_STATE primary and matched keys"
                : "GITHUB_OUTPUT cache-hit, cache-primary-key, cache-matched-key",
        rules: r(["CA3", "CA5"]),
    };
    if (kind === "restore") return [...restore, runner];
    return [
        ...restore,
        runner,
        ...save("post", "the job succeeded and the restore was not an exact primary-key hit", ["CA6"]),
    ];
}

function model(kind: Kind, line: boolean): ActionModel {
    const lr = line ? ["S1.2"] : [];
    const r = (rules: string[]) => [...rules, ...lr];
    const action = kind === "cache" ? "actions/cache" : `actions/cache/${kind}`;
    const file = kind === "cache" ? "action.yml" : `${kind}/action.yml`;
    return {
        action,
        version: line ? "v4 line" : "v6.1.0",
        provenance: "official",
        manifest: line ? `actions/cache ${file} at every v4.x tag (S1.2)` : `actions/cache@55cc834:${file}`,
        revisions: line ? [] : [{ sha: "55cc8345863c7cc4c66a329aec7e433d2d1c52a9", tag: "v6.1.0" }],
        tags: line ? [] : ["v6.1.0"],
        major: line ? "v4" : "v6",
        inputs: line ? lineDefaults(inputs(kind, lr), []) : inputs(kind, lr),
        outputs:
            kind === "save"
                ? []
                : [
                      output(
                          "cache-hit",
                          "platform",
                          "'true' for an exact (case-insensitive) primary-key match, 'false' for a restore-key match, unset on a miss",
                          r(["CA3", "CA1"])
                      ),
                      ...(kind === "restore"
                          ? [
                                output("cache-primary-key", "input", "the key input", r(["CA5"])),
                                output(
                                    "cache-matched-key",
                                    "resource",
                                    "the key of the restored entry, set on a hit",
                                    r(["CA5", "CA2"])
                                ),
                            ]
                          : []),
                  ],
        transfers:
            kind === "restore"
                ? [
                      {
                          from: "key",
                          to: "cache-primary-key",
                          kind: "transform",
                          certainty: "definite",
                          rules: r(["CA5"]),
                      },
                  ]
                : [],
        effects: effects(kind, lr),
        lifecycle:
            kind === "cache" ? { main: true, post: { if: "success()", rules: r(["CA6", "R6"]) } } : { main: true },
        resource: {
            kind: "cache",
            restore: kind !== "save",
            save:
                kind === "restore"
                    ? undefined
                    : kind === "save"
                      ? { stage: "main", condition: "always attempted (the step's own if: decides)", rules: r(["CA7"]) }
                      : {
                            stage: "post",
                            condition: line
                                ? "success() and the restore was not an exact primary-key hit; at v4.0.0-v4.0.2 the post condition is success() || github.event.inputs.save-always"
                                : "success() and the restore was not an exact primary-key hit",
                            rules: r(["CA6", "R6"]),
                        },
            rules: r(["CA2", "CA9", "CA11"]),
        },
        unknown: [
            { what: "the cache service's key matching, scopes and eviction", rules: ["NV3", "CA11", "CA14"] },
            { what: "the cache version's compression method", rules: ["NV4"] },
        ],
        limitations: [
            line
                ? "v4 is a mutable tag (NV1); at v4.0.0-v4.0.2 the post step's condition also admits a workflow_dispatch input named save-always (S1.2)"
                : "the v6 major tag is verified at v6.1.0 (55cc834) only; the tag may move (NV1)",
        ],
    };
}

export const CACHE: ActionModel[] = (["cache", "restore", "save"] as const).flatMap((k) => [
    model(k, false),
    model(k, true),
]);
