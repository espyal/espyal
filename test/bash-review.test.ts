// Phase 4 review findings: each a regression test with the exact path present (and its certainty) or absent.
import { describe, expect, it } from "vitest";
import { buildGraph } from "../src/generate.js";
import { FlowGraph } from "../src/flow.js";
import { ALLOWED, helpers } from "./helpers.js";

const WF = ".github/workflows/w.yml";
const ENV = ["        env:", "          V: ${{ inputs.v }}"];

function build(files: Record<string, string>) {
    const sources = Object.entries(files).map(([path, text]) => ({ path, text }));
    const g = buildGraph(
        sources,
        "x",
        sources.map((s) => s.path)
    ).graph;
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const at = (type: string, file: string, code: string) => {
        const n = h.all(type, { file }).find((x) => x.language === "bash" && h.code(x) === code);
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} in ${file}`);
        return n.id;
    };
    /** Certainty of the shortest path from input `name` to the FileWrite `code` of `file`, or "none". */
    const reaches = (name: string, file: string, code: string) =>
        f.trace({ from: [h.one("Input", { name }).id], to: [at("FileWrite", file, code)], maxCallDepth: 16 }).paths[0]
            ?.certainty ?? "none";
    const ends = (name: string) =>
        f
            .trace({ from: [h.one("Input", { name }).id] })
            .paths.map((p) => p.end.kind)
            .sort();
    const shellDiagnostics = () =>
        h
            .all("Diagnostic")
            .filter((d) => d.language === "bash")
            .map((d) => d.name);
    // Every flow has an allowed shape and every edge both ends.
    for (const e of g.edges.filter((x) => x.rel === "FLOWS_TO")) {
        const [a, b] = [g.node(e.from), g.node(e.to)];
        expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
    }
    expect(g.dangling()).toEqual([]);
    return { g, h, f, at, reaches, ends, shellDiagnostics };
}
const job = (steps: string[]) =>
    [
        "on:",
        "  workflow_dispatch:",
        "    inputs:",
        "      v: {}",
        "      w: {}",
        "jobs:",
        "  j:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        ...steps,
        "",
    ].join("\n");
const run = (script: string, more: string[] = ENV) => [
    "      - run: |",
    ...script.split("\n").map((l) => `          ${l}`),
    ...more,
];
/** One inline step running `script` with V = inputs.v, plus repository `files`. */
const step = (script: string, files: Record<string, string> = {}) => build({ [WF]: job(run(script)), ...files });

describe("review: a ${{ }} placeholder is never a shell variable", () => {
    it("defines, kills and reads nothing under an interpolated name", () => {
        const t = build({
            [WF]: job(
                run('${{ inputs.w }}="$V"\necho "${${{ inputs.w }}}" > out.txt\necho "${#${{ inputs.w }}}" > n.txt')
            ),
        });
        expect(t.h.all("ShellVariable").map((n) => n.name)).toEqual(["V"]);
        expect(t.reaches("v", WF, "> out.txt")).toBe("none");
        expect(t.reaches("v", WF, "> n.txt")).toBe("none");
        // No kill either: X keeps its value across `${{ }}=…`.
        expect(step('X="$V"\n${{ inputs.w }}=const\necho "$X" > out.txt').reaches("v", WF, "> out.txt")).toBe(
            "definite"
        );
        for (const s of [
            "export ${{ inputs.w }}=1",
            "declare ${{ inputs.w }}=1",
            "for ${{ inputs.w }} in a b; do :; done",
            "read ${{ inputs.w }} <<< a",
        ])
            expect(build({ [WF]: job(run(s, [])) }).h.all("ShellVariable"), s).toEqual([]);
    });
});

describe("review: break and continue", () => {
    it("carries the state at continue to the next iteration and at break to the loop's exit", () => {
        const cont = 'X=a\nfor i in 1 2; do X="$V"; if c; then continue; fi; X=const; done\necho "$X" > out.txt';
        const brk = 'X=a\nwhile true; do X="$V"; if c; then break; fi; X=const; done\necho "$X" > out.txt';
        const outer = 'for a in 1; do for b in 1; do X="$V"; break 2; done; X=const; done\necho "$X" > out.txt';
        for (const s of [cont, brk, outer]) expect(step(s).reaches("v", WF, "> out.txt"), s).toBe("possible");
        // After an unconditional break nothing runs: the value set before it is the only one.
        const after = 'X=a\nfor i in 1; do X="$V"; break; X=const; done\necho "$X" > out.txt';
        expect(step(after).reaches("v", WF, "> out.txt")).toBe("possible");
    });
});

describe("review: set -- replaces the positional parameters", () => {
    it("binds $i to the i-th operand and $@ to all of them", () => {
        const t = step('set -- "$V" b\necho "$1" > one.txt\necho "$2" > two.txt\necho "$@" > all.txt');
        expect(t.reaches("v", WF, "> one.txt")).toBe("definite");
        expect(t.reaches("v", WF, "> two.txt")).toBe("none");
        expect(t.reaches("v", WF, "> all.txt")).toBe("possible");
        // In a function: its own arguments are gone after `set --`.
        const f = step('f() { set -- x; echo "$1" > f1.txt; }\nf "$V"');
        expect(f.reaches("v", WF, "> f1.txt")).toBe("none");
        // `shift` after `set --`: $1 is one of the later operands (the shift count is not tracked).
        expect(step('set -- a "$V"\nshift\necho "$1" > one.txt').reaches("v", WF, "> one.txt")).toBe("definite");
        expect(step('set -- a "$V" b\nshift\necho "$1" > one.txt').reaches("v", WF, "> one.txt")).toBe("possible");
        expect(step('set -- "$V" b\nshift\necho "$1" > one.txt').reaches("v", WF, "> one.txt")).toBe("none");
    });
});

describe('review: "$@" forwards every argument', () => {
    it("binds a spreading word to every later parameter", () => {
        const t = build({
            [WF]: job(run('./s.sh a "$V"')),
            "s.sh": '#!/bin/bash\nf() { echo "$2" > two.txt; }\nf "$@"\n./u.sh "$@"\ng() { echo "$2" > g2.txt; }\ng "$@" x\n',
            "u.sh": '#!/bin/bash\necho "$2" > u2.txt\n',
        });
        expect(t.reaches("v", "s.sh", "> two.txt")).toBe("possible");
        expect(t.reaches("v", "u.sh", "> u2.txt")).toBe("possible");
        expect(t.reaches("v", "s.sh", "> g2.txt")).toBe("possible");
        // A word after the spread may land anywhere from its own position on: possible, not definite.
        const h = step('h() { echo "$2" > h2.txt; echo "$1" > h1.txt; }\nh "$V" "$@" "$V"');
        expect(h.reaches("v", WF, "> h1.txt")).toBe("definite");
        expect(h.reaches("v", WF, "> h2.txt")).toBe("possible");
    });
});

describe("review: exports from a function or a sourced file", () => {
    const child = { "c.sh": '#!/bin/bash\necho "$X" > child.txt\n', "env.sh": 'export X="$V"\n' };
    it("reach a child process started after the call", () => {
        expect(step('f() { export X="$V"; }\nf\n./c.sh', child).reaches("v", "c.sh", "> child.txt")).toBe("possible");
        expect(step("source ./env.sh\n./c.sh", child).reaches("v", "c.sh", "> child.txt")).toBe("possible");
        // A function-local variable, exported, is gone after the return.
        const local = step('f() { local X; export X="$V"; }\nf\n./c.sh', child);
        expect(local.reaches("v", "c.sh", "> child.txt")).toBe("none");
    });
});

describe("review: unset in a callee", () => {
    it("kills the caller's definition when the callee always unsets, weakens it when it may", () => {
        const files = { "u.sh": "unset X\n" };
        const always = step('f() { unset X; }\nX="$V"\nf\necho "$X" > out.txt');
        expect(always.reaches("v", WF, "> out.txt")).toBe("none");
        const maybe = step('f() { if c; then unset X; fi; }\nX="$V"\nf\necho "$X" > out.txt');
        expect(maybe.reaches("v", WF, "> out.txt")).toBe("possible");
        expect(step('X="$V"\nsource ./u.sh\necho "$X" > out.txt', files).reaches("v", WF, "> out.txt")).toBe("none");
        // A local unset does not touch the caller's variable.
        const local = step('f() { local X; unset X; }\nX="$V"\nf\necho "$X" > out.txt');
        expect(local.reaches("v", WF, "> out.txt")).toBe("definite");
    });
});

describe("review: read with a computed target", () => {
    it("defines no REPLY and kills nothing", () => {
        const t = step('REPLY="$V"\nread "$NAME" <<< x\necho "$REPLY" > out.txt');
        expect(t.reaches("v", WF, "> out.txt")).toBe("definite");
        const read = t.at("ShellCommand", WF, 'read "$NAME"');
        expect(t.g.out(read, "WRITES")).toEqual([]);
    });
});

describe("review: source without arguments keeps the positional parameters", () => {
    it("binds the caller's $1 (or what set -- made it) to the sourced file's $1", () => {
        const lib = { "lib.sh": 'echo "$1" > lib1.txt\n' };
        const t = build({ [WF]: job(run('./s.sh "$V"')), "s.sh": "#!/bin/bash\nsource ./lib.sh\n", ...lib });
        expect(t.reaches("v", "lib.sh", "> lib1.txt")).toBe("definite");
        const set = build({
            [WF]: job(run('./s.sh "$V"')),
            "s.sh": "#!/bin/bash\nset -- a\nsource ./lib.sh\n",
            ...lib,
        });
        expect(set.reaches("v", "lib.sh", "> lib1.txt")).toBe("none");
        expect(step('set -- "$V"\nsource ./lib.sh', lib).reaches("v", "lib.sh", "> lib1.txt")).toBe("definite");
    });
});

describe("review: a file started from several directories", () => {
    it("reports the bindings of its relative calls as possible and marks the call ambiguous", () => {
        const t = build({
            [WF]: job([
                ...run('./two.sh "$V"', ["        working-directory: a", ...ENV]),
                ...run('./a/two.sh "$W"', ["        env:", "          W: ${{ inputs.w }}"]),
            ]),
            "a/two.sh": '#!/bin/bash\n./x.sh "$1"\n',
            "x.sh": '#!/bin/bash\necho "$1" > root.txt\n',
            "a/x.sh": '#!/bin/bash\necho "$1" > a.txt\n',
        });
        // Cross-context (v only reaches a/x.sh at run time): reported, but never as definite.
        expect(t.reaches("v", "x.sh", "> root.txt")).toBe("possible");
        expect(t.reaches("w", "a/x.sh", "> a.txt")).toBe("possible");
        const calls = t.g.edges.filter((e) => e.rel === "CALLS_SCRIPT" && t.g.node(e.from).file === "a/two.sh");
        expect(calls.map((e) => [t.g.node(e.to).name, JSON.parse(e.props!).ambiguousStart])).toEqual([
            ["x.sh", true],
            ["a/x.sh", true],
        ]);
    });
});

describe("review: shell options", () => {
    it("skips option arguments, ends at --, and reads code from stdin with -s", () => {
        const files = { "x.sh": '#!/bin/bash\necho "$1" > x1.txt\n' };
        expect(step('bash -o errexit x.sh "$V"', files).reaches("v", "x.sh", "> x1.txt")).toBe("definite");
        expect(step('bash -eo pipefail -- x.sh "$V"', files).reaches("v", "x.sh", "> x1.txt")).toBe("definite");
        expect(step('echo "$V" | bash -s stable', files).ends("v")).toContain("eval");
    });
});

describe("review: heredoc body ranges", () => {
    it("end before the delimiter line", () => {
        const t = build({ "a.sh": "cat <<EOF\nhello $X\nEOF\ncat <<-E2\n\tbody\n\tE2\n" });
        const words = t.h.all("Redirect", { file: "a.sh" }).map((r) => {
            const body = t.g.out(r.id, "SON").find((e) => e.key === "hdoc")!.to;
            return [t.h.code(t.g.node(body)), t.h.out(body, "SON").map((p) => t.h.code(p))];
        });
        expect(words).toEqual([
            ["hello $X\n", ["hello ", "$X", "\n"]],
            ["\tbody\n", ["\tbody\n"]],
        ]);
        // An expression in the delimiter line is not in the body.
        const d = build({ [WF]: job(run("cat <<${{ inputs.v }}\nhello\n${{ inputs.v }}", [])) });
        expect(d.h.all("Interpolation").map((n) => d.h.props(n).context)).toEqual(["redirect-target", "other"]);
    });
});

describe("review: summaries propagate callees first", () => {
    it("converges for a 10-deep function chain and 8 nested sources", () => {
        const fns =
            Array.from({ length: 10 }, (_, i) => `f${i}() { f${i + 1}; }`).join("\n") +
            '\nf10() { X="$V"; }\nf0\necho "$X" > out.txt';
        const t = step(fns);
        expect([t.reaches("v", WF, "> out.txt"), t.shellDiagnostics()]).toEqual(["possible", []]);
        const files: Record<string, string> = { "s8.sh": 'X="$V"\n' };
        for (let i = 0; i < 8; i++) files[`s${i}.sh`] = `source ./s${i + 1}.sh\n`;
        const s = step('source ./s0.sh\necho "$X" > out.txt', files);
        expect([s.reaches("v", WF, "> out.txt"), s.shellDiagnostics()]).toEqual(["possible", []]);
    });
});

// Phase 5, Stage 1: two fixes the mutation check found unguarded.
describe("review: strengthened guards", () => {
    it("does not leak a function-local export into the caller's environment", () => {
        const child = { "c.sh": '#!/bin/bash\necho "$X" > child.txt\n' };
        const t = step('f() { local X; export X=const; }\nX="$V"\nf\n./c.sh', child);
        expect(t.reaches("v", "c.sh", "> child.txt")).toBe("none");
    });

    it("keeps every target of a call site: each call edge into a resolved file is marked assumed-checkout", () => {
        const t = build({
            [WF]: job([...run('./two.sh "$V"', ["        working-directory: a", ...ENV]), ...run('./a/two.sh "$V"')]),
            "a/two.sh": '#!/bin/bash\n./x.sh "$1"\n',
            "x.sh": '#!/bin/bash\necho "$1" > root.txt\n',
        });
        const [p] = t.f.trace({
            from: [t.h.one("Input", { name: "v" }).id],
            to: [t.at("FileWrite", "x.sh", "> root.txt")],
            maxCallDepth: 16,
        }).paths;
        expect(p.edges.filter((e) => e.call).map((e) => [e.call, e.workspace])).toEqual([
            ["enter", "assumed-checkout"],
            ["enter", "assumed-checkout"],
        ]);
    });
});
