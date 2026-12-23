// Phase 4, Stages 3–4: shell semantics and data flow. Exact expected paths, hard negatives (paths that must not exist)
// and ends, over inline `run:` scripts and shell files.
import { describe, expect, it } from "vitest";
import { FILTERS } from "../src/bash/semantics.js";
import { buildGraph } from "../src/generate.js";
import { FlowGraph, type FlowPath } from "../src/flow.js";
import type { Graph } from "../src/graph.js";
import { ALLOWED, helpers, single } from "./helpers.js";

const WF = ".github/workflows/w.yml";
const yaml = (script: string) =>
    [
        "on: push",
        "jobs:",
        "  j:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        ...script.split("\n").map((l) => (l ? `          ${l}` : "")),
        "",
    ].join("\n");

/** Graph, lookups and traces for one inline script. */
function sh(script: string) {
    const r = single(yaml(script), WF);
    return { ...r, ...tools(r.graph, r.sources) };
}
function tools(g: Graph, sources: { path: string; text: string }[]) {
    const h = helpers(g, sources);
    const f = FlowGraph.fromGraph(g);
    const bash = (type: string) => h.all(type).filter((n) => n.language === "bash");
    /** The `i`-th bash AST node of `type` whose source text is `code`. */
    const ast = (type: string, code: string, i = 0) => {
        const n = bash(type).filter((x) => h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} #${i}`);
        return n.id;
    };
    const assign = (code: string, i = 0) => ast("Assign", code, i);
    const read = (code: string, i = 0) => ast("ParamExp", code, i);
    /** The semantic node of `type` derived from the AST node with source `code`. */
    const sem = (type: string, code: string, i = 0) => {
        const n = bash(type).filter((x) => h.code(x) === code)[i];
        if (!n) throw new Error(`no ${type} ${JSON.stringify(code)} #${i}`);
        return n;
    };
    const command = (code: string, i = 0) => sem("ShellCommand", code, i);
    const path = (a: string, b: string, context: string[] = []) =>
        f.trace({ from: [a], to: [b], context }).paths[0] ?? null;
    const kinds = (p: FlowPath | null) => p && p.edges.map((e) => `${e.kind}/${e.via}`);
    const ends = (id: string) => [...new Set(f.trace({ from: [id] }).paths.map((p) => p.end.kind))].sort();
    /** Backward origins of `id`: "<end kind> <code of the origin>". */
    const origins = (id: string) =>
        f
            .trace({ to: [id] })
            .paths.map((p) => {
                const n = g.node(p.nodes[0].id);
                return `${p.end.kind} ${n.layer === "ast" ? h.code(n) : n.type}`;
            })
            .sort();
    return { h, f, ast, assign, read, sem, command, path, kinds, ends, origins };
}

describe("shell definitions and references", () => {
    it("flows an assignment to its reference, through the word, into the command and the job log", () => {
        const t = sh('X=a\necho "$X"');
        const p = t.path(t.assign("X=a"), t.sem("StandardStream", 'X=a\n          echo "$X"').id)!;
        expect(t.kinds(p)).toEqual(["value/REACHES", "value/SON", "value/SON", "value/ARGUMENT", "value/STDOUT"]);
        expect(p.certainty).toBe("definite");
        expect(t.ends(t.assign("X=a"))).toEqual(["log"]);
        expect(t.origins(t.read("$X"))).toEqual(["constant X=a"]);
        // Identity and access: one variable, written by the assignment's command, read by echo.
        const v = t.h.one("ShellVariable", { name: "X" });
        expect(t.h.props(v)).toEqual({ scope: "program" });
        expect(t.h.into(v.id, "WRITES").map((c) => c.type)).toEqual(["ShellCommand"]);
        expect(t.h.into(v.id, "READS").map((c) => c.name)).toEqual(["echo"]);
        expect(t.h.into(v.id, "DECLARES").map((x) => [x.type, t.h.props(x).kind])).toEqual([
            ["ShellProcess", "script"],
        ]);
    });

    it("kills an earlier value with a later unconditional assignment", () => {
        const t = sh('X=a\nX=b\necho "$X"');
        expect(t.path(t.assign("X=a"), t.read("$X"))).toBeNull();
        expect(t.path(t.assign("X=b"), t.read("$X"))!.certainty).toBe("definite");
        expect(t.ends(t.assign("X=a"))).toEqual(["unread-variable"]);
    });

    it("keeps both values of a conditional assignment, as possible", () => {
        const t = sh('if test -n "$1"; then X=a; else X=b; fi\necho "$X"\ncase "$1" in y) Y=c;; esac\necho "$Y"');
        for (const a of ["X=a", "X=b"]) expect(t.path(t.assign(a), t.read("$X"))!.certainty).toBe("possible");
        expect(t.origins(t.read("$X"))).toEqual(["constant X=a", "constant X=b"]);
        // No `*)` branch: Y may also be the environment's, so it is a (partial) free read.
        expect(t.path(t.assign("Y=c"), t.read("$Y"))!.certainty).toBe("possible");
        expect(t.shell[0].free.map((x) => x.name)).toEqual(["Y"]);
        expect(t.ends(t.read("$1"))).toEqual(["condition"]);
    });

    it("merges && and || branches and stops a sequence at exit (a subshell's only ends the subshell)", () => {
        // `exit` in a subshell ends only the subshell.
        const t = sh('X=a\ntest -f f && X=b\n(exit 3)\ntest -f g || exit 1\necho "$X"\nexit 0\nX=c');
        expect(t.origins(t.read("$X"))).toEqual(["constant X=a", "constant X=b"]);
        expect(t.shell[0].final.X).toEqual({ defs: [t.assign("X=a"), t.assign("X=b")], inherited: false });
    });

    it("iterates loops to a fixed point: a value assigned later in the body reaches the next iteration", () => {
        const t = sh('X=a\nwhile read -r line; do echo "$X"; X="$line"; done < list.txt\necho "$X"');
        // Phase 5: the file's content comes from its version at job start (list.txt is not written earlier).
        expect(t.origins(t.read("$X"))).toEqual(["constant X=a", "initial-file ResourceVersion"]);
        expect(t.kinds(t.path(t.sem("FileRead", "< list.txt").id, t.read("$X")))).toEqual([
            "value/STDIN",
            "member/REACHES",
            "value/SON",
            "value/SON",
            "value/SON",
            "value/REACHES",
        ]);
        expect(t.path(t.assign("X=a"), t.read("$X", 1))!.certainty).toBe("possible");
        expect(t.h.all("Diagnostic").filter((d) => d.name === "SHELL_ANALYSIS_LIMIT")).toEqual([]);
    });

    it("binds a for variable to each word of its items, with word splitting marked on unquoted expansions", () => {
        const t = sh('L="a b"\nfor f in $L "$M"; do echo $f "$f"; done');
        const iter = t.ast("WordIter", 'f in $L "$M"');
        expect(t.kinds(t.path(t.assign('L="a b"'), t.read("$f")))).toEqual([
            "value/REACHES",
            "value/SON",
            "member/SON",
            "member/REACHES",
        ]);
        const into = (word: string) =>
            t.h
                .into(word, "FLOWS_TO")
                .map((n) => [
                    n.type,
                    JSON.parse(t.graph.edges.find((e) => e.from === n.id && e.to === word)!.props!).split,
                ]);
        expect(into(t.ast("Word", "$L"))).toEqual([["ParamExp", true]]);
        expect(into(t.ast("Word", "$f"))).toEqual([["ParamExp", true]]);
        expect(into(t.ast("Word", '"$f"'))).toEqual([["DblQuoted", undefined]]);
        expect(into(t.ast("DblQuoted", '"$f"'))).toEqual([["ParamExp", undefined]]);
        expect(t.h.out(iter, "SON").length).toBeGreaterThan(0);
        expect(t.shell[0].free.map((x) => x.name)).toEqual(["M"]);
    });
});

describe("shell checks that narrow a variable (fail-closed validation)", () => {
    /** Whether the path from `X=a` to the last `$X` passes the left operand word of the `=~` test. */
    const via = (script: string) => {
        const t = sh(`X=a\n${script}\necho "$X"`);
        const reads = t.h.all("ParamExp").filter((n) => n.language === "bash" && t.h.code(n) === "$X");
        const test = t.h.all("BinaryTest").find((n) => t.h.props(n).opName === "TsReMatch")!;
        const operand = t.graph.edges.find((e) => e.from === test.id && e.rel === "SON" && e.key === "x")!.to;
        const p = t.path(t.assign("X=a"), reads.at(-1)!.id);
        return !!p && p.nodes.some((n) => n.id === operand);
    };

    it("routes a value through an anchored =~ check that ends the script when it fails", () => {
        expect(via("[[ $X =~ ^[0-9]+$ ]] || exit 1")).toBe(true);
        expect(via('if ! [[ "$X" =~ ^[a-z]+$ ]]; then exit 1; fi')).toBe(true);
        expect(via("[[ $X =~ ^[0-9]+$ && -n $Y ]] || exit 1")).toBe(true);
        expect(via("if [[ $X =~ ^[0-9]+$ ]]; then :; else exit 1; fi")).toBe(true);
    });

    it("does not narrow on a check that does not fail closed, or matches literally or unanchored", () => {
        expect(via("[[ $X =~ ^[0-9]+$ ]] || echo bad")).toBe(false);
        expect(via("[[ $X =~ ^[0-9]+$ ]] || (exit 1)")).toBe(false);
        expect(via('[[ $X =~ "^[0-9]+$" ]] || exit 1')).toBe(false);
        expect(via("[[ $X =~ [0-9]+ ]] || exit 1")).toBe(false);
        expect(via("[[ $X =~ ^[0-9]+$ || -z $Y ]] || exit 1")).toBe(false);
    });

    it("makes a value compared equal to a literal word a constant on that branch", () => {
        const gone = (script: string) => {
            const t = sh(`X=a\n${script}\necho "$X"`);
            const reads = t.h.all("ParamExp").filter((n) => n.language === "bash" && t.h.code(n) === "$X");
            return t.path(t.assign("X=a"), reads.at(-1)!.id) === null;
        };
        expect(gone('case "$X" in --strict|--fast) ;; *) exit 1;; esac')).toBe(true);
        expect(gone('[ "$X" = yes ] || exit 1')).toBe(true);
        expect(gone("[[ $X == yes ]] || exit 1")).toBe(true);
        // A glob pattern, a missing catch-all, a fall-through item or a non-exiting branch keep the value.
        expect(gone('case "$X" in --s*) ;; *) exit 1;; esac')).toBe(false);
        expect(gone('case "$X" in --strict) ;; esac')).toBe(false);
        expect(gone('case "$X" in --strict) ;& *) exit 1;; esac')).toBe(false);
        expect(gone('[ "$X" != yes ] || exit 1')).toBe(false);
        expect(gone("[[ $X == y* ]] || exit 1")).toBe(false);
    });
});

describe("shell processes and scopes", () => {
    it("keeps a command-local assignment in that command's environment only", () => {
        const t = sh('X=$(date) curl https://x\necho "$X"');
        expect(t.path(t.assign("X=$(date)"), t.read("$X"))).toBeNull();
        expect(t.ends(t.assign("X=$(date)"))).toEqual(["external-command"]);
        expect(t.path(t.assign("X=$(date)"), t.command("X=$(date) curl https://x").id)!.edges[0]).toMatchObject({
            via: "ENVIRONMENT",
            channel: "environment",
        });
        expect(t.shell[0].commands.find((c) => c.name === "curl")!.env.X).toEqual({
            defs: [t.assign("X=$(date)")],
            inherited: false,
        });
    });

    it("never lets a subshell's or pipeline element's assignment reach the parent", () => {
        const t = sh('X=a\n(X=b; echo "$X")\necho hi | X=c\nY=$(X=d; echo "$X")\necho "$X" "$Y"');
        const last = t.read("$X", 2);
        for (const a of ["X=b", "X=c", "X=d"]) expect(t.path(t.assign(a), last), a).toBeNull();
        expect(t.path(t.assign("X=a"), last)!.certainty).toBe("definite");
        // Inside, the subshell sees its own value and the parent's copy.
        expect(t.origins(t.read("$X"))).toEqual(["constant X=b"]);
        expect(t.origins(t.read("$X", 1))).toEqual(["constant X=d"]);
        const procs = t.h.all("ShellProcess").map((p) => t.h.props(p).kind);
        expect(procs.sort()).toEqual(["pipeline", "pipeline", "script", "subshell", "substitution"]);
    });

    it("captures a command substitution's output, and nothing of an opaque command's arguments", () => {
        const t = sh('U=https://x\nY=$(echo "$U")\nR=$(curl "$U")\necho "$Y" "$R"');
        expect(t.kinds(t.path(t.assign("U=https://x"), t.read("$Y")))).toEqual([
            "value/REACHES",
            "value/SON",
            "value/SON",
            "value/ARGUMENT",
            "value/STDOUT",
            "value/STDOUT",
            "value/SON",
            "value/SON",
            "value/REACHES",
        ]);
        expect(t.path(t.assign("U=https://x"), t.read("$R"))).toBeNull();
        expect(t.origins(t.read("$R"))).toEqual(["command-output StandardStream"]);
        expect(t.ends(t.read("$U", 1))).toEqual(["external-command"]);
    });

    it("pipes stdout into the next element's stdin, read by read and filters", () => {
        const t = sh('A=v\necho "$A" | tr a b | while read -r line; do echo "$line" > out.txt; done');
        const p = t.path(t.assign("A=v"), t.sem("FileWrite", "> out.txt").id)!;
        expect(t.kinds(p)).toEqual([
            "value/REACHES",
            "value/SON",
            "value/SON",
            "value/ARGUMENT",
            "value/STDOUT",
            "value/STDIN",
            "transform/FILTER",
            "value/STDOUT",
            "value/STDIN",
            "member/REACHES",
            "value/SON",
            "value/SON",
            "value/ARGUMENT",
            "value/STDOUT",
        ]);
        expect(p.certainty).toBe("possible");
        // Phase 5: past the file write into the file's version, which no later operation reads.
        expect(t.ends(t.assign("A=v"))).toEqual(["file-state"]);
        expect(t.h.props(t.sem("FileWrite", "> out.txt"))).toEqual({ path: "out.txt", append: false, fd: "1" });
        expect([...FILTERS]).toContain("tr");
    });
});

describe("shell functions", () => {
    const t = sh(
        [
            'show() { echo "$V"; }',
            "V=one; show",
            "V=two; show",
            'scoped() { local V=inner; echo "$V"; }',
            'scoped; echo "$V"',
            "setter() { R=val; }",
            'setter; echo "$R"',
            'args() { echo "$1" "$@"; }',
            'A=x; args "$A" b',
        ].join("\n")
    );
    const site = (code: string) => t.command(code).id;
    const show = t.read("$V");

    it("reads the caller's variable at each call site only (dynamic scoping, bound per site)", () => {
        const implicit = t.h.one("ImplicitInput", { name: "V", language: "bash" });
        expect(t.h.props(implicit)).toEqual({ context: "shell" });
        const one = t.path(t.assign("V=one"), show)!;
        expect(t.kinds(one)).toEqual(["value/BINDS", "value/REACHES"]);
        expect(one.edges[0]).toMatchObject({ call: "enter", site: site("show") });
        expect(one.contextDependent).toBe(true);
        // Out of the function's stdout only at the call where the value went in (no context-insensitive mixing).
        const out = (i: number) => t.sem("StandardStream", "show", i).id;
        expect(
            t
                .path(t.assign("V=one"), out(0))!
                .edges.filter((e) => e.call)
                .map((e) => [e.call, e.site])
        ).toEqual([
            ["enter", site("show")],
            ["exit", site("show")],
        ]);
        expect(t.path(t.assign("V=one"), out(1))).toBeNull();
        expect(t.path(t.assign("V=two"), out(0))).toBeNull();
        expect(t.path(t.assign("V=two"), out(1))).not.toBeNull();
        // Inside the call of the first site, only the first value reaches the read.
        const inFirst = t.f.trace({ to: [show], context: [site("show")] }).paths.map((p) => p.nodes[0].id);
        expect(inFirst).toContain(t.assign("V=one"));
        expect(inFirst).not.toContain(t.assign("V=two"));
    });

    it("keeps local variables in the function", () => {
        expect(t.path(t.assign("V=inner"), t.read("$V", 2))).toBeNull();
        expect(t.path(t.assign("V=inner"), t.read("$V", 1))!.certainty).toBe("definite");
        expect(t.origins(t.read("$V", 2))).toEqual(["constant V=two"]);
        expect(t.h.props(t.h.all("ShellVariable").find((v) => t.h.props(v).scope === "function-local")!)).toEqual({
            scope: "function-local",
        });
    });

    it("returns the names a function assigns as possible definitions after the call", () => {
        const p = t.path(t.assign("R=val"), t.read("$R"))!;
        expect(t.kinds(p)).toEqual(["value/RETURNS", "value/REACHES"]);
        expect(p.edges[0]).toMatchObject({ call: "exit", site: site("setter") });
        expect(p.certainty).toBe("possible");
        const fn = t.shell[0].functions.find((f) => f.name === "setter")!;
        expect(fn.assigns).toEqual(["R"]);
    });

    it("binds arguments to positional parameters, and every argument to $@", () => {
        const one = t.path(t.assign("A=x"), t.read("$1"))!;
        expect(t.kinds(one)).toEqual(["value/REACHES", "value/SON", "value/SON", "value/ARGUMENT", "value/REACHES"]);
        expect(one.certainty).toBe("definite");
        expect(t.path(t.assign("A=x"), t.read("$@"))!.certainty).toBe("possible");
        expect(t.shell[0].functions.find((f) => f.name === "args")!.params).toEqual(["1", "@"]);
    });

    it("terminates on recursion with summaries", () => {
        const r = sh('f() { X="$1"; f "$X"; }\nf a\necho "$X"');
        const p = r.path(r.read("$1"), r.read("$X", 1))!;
        expect(r.kinds(p)).toEqual(["value/SON", "value/SON", "value/SON", "value/RETURNS", "value/REACHES"]);
        expect(r.f.trace({ from: [r.read("$1")] }).paths.length).toBeGreaterThan(0);
        expect(r.h.all("Diagnostic").filter((d) => d.name === "SHELL_ANALYSIS_LIMIT")).toEqual([]);
    });
});

describe("shell streams, files and boundaries", () => {
    it("expands a heredoc into stdin and writes it to $GITHUB_OUTPUT without inferring output names", () => {
        const t = sh('V=$(cat version.txt)\ncat <<EOF >> "$GITHUB_OUTPUT"\nversion=$V\nEOF');
        const fw = t.sem("FileWrite", '>> "$GITHUB_OUTPUT"');
        const target = "RunnerVariable_" + fw.props!.match(/RunnerVariable_(\w+)/)![1];
        expect(t.h.props(fw)).toEqual({ append: true, fd: "1", target }); // no static path
        expect(t.graph.node(target)).toMatchObject({ layer: "synthetic", name: "GITHUB_OUTPUT" });
        const p = t.path(t.sem("FileRead", "version.txt").id, fw.id)!;
        expect(t.kinds(p)).toEqual([
            "value/STDOUT",
            "value/STDOUT",
            "value/STDOUT",
            "value/SON",
            "value/SON",
            "value/REACHES",
            "interpolate/SON",
            "value/STDIN",
            "transform/FILTER",
            "value/STDOUT",
        ]);
        // Phase 5: the record's value also reaches its runner-state version (the step has no id: dropped; any text $V
        // brings may start other records: unknown-record).
        expect(t.ends(t.assign("V=$(cat version.txt)"))).toEqual(["dropped-record", "runner-file", "unknown-record"]);
        expect(t.h.all("Output").concat(t.h.all("CallOutput"))).toEqual([]);
        // $GITHUB_OUTPUT itself is a free read (Stage 5 binds the runner variable).
        expect(t.shell[0].free.map((x) => x.name)).toEqual(["GITHUB_OUTPUT"]);
    });

    it("does not target the runner file once the variable is reassigned", () => {
        const t = sh('GITHUB_OUTPUT=/tmp/o\necho x=1 >> "$GITHUB_OUTPUT"');
        expect(t.h.props(t.sem("FileWrite", '>> "$GITHUB_OUTPUT"')).target).toBeUndefined();
    });

    it("feeds a here-string into stdin and tees it to the step summary", () => {
        const t = sh('M=hi\ntee -a "$GITHUB_STEP_SUMMARY" <<< "$M"');
        const fw = t.sem("FileWrite", '"$GITHUB_STEP_SUMMARY"');
        expect(t.h.props(fw)).toMatchObject({ append: true, fd: "1" });
        expect(t.kinds(t.path(t.assign("M=hi"), fw.id))).toEqual([
            "value/REACHES",
            "value/SON",
            "value/SON",
            "value/STDIN",
            "value/STDOUT",
        ]);
        // Phase 5: also into the step's summary version.
        expect(t.ends(t.assign("M=hi"))).toEqual(["job-summary", "log", "runner-file"]);
    });

    it("models parameter expansion operators", () => {
        const t = sh("X=v\necho ${X:-$1} ${X#p} ${#X} ${!X} ${X/a/b} $((X + 1))");
        const into = (code: string) => t.path(t.assign("X=v"), t.read(code))!.edges[0];
        expect(into("${X:-$1}")).toMatchObject({ kind: "select", certainty: "possible" });
        expect(into("${X#p}")).toMatchObject({ kind: "transform", certainty: "definite" });
        expect(into("${#X}")).toMatchObject({ kind: "size" });
        expect(into("${!X}")).toMatchObject({ kind: "selector" });
        expect(into("${X/a/b}")).toMatchObject({ kind: "transform" });
        expect(t.origins(t.read("${X:-$1}"))).toEqual(["caller ShellParameter", "constant X=v"]);
        expect(t.kinds(t.path(t.read("$1"), t.read("${X:-$1}")))).toEqual(["value/SON", "select/SON"]);
        expect(t.kinds(t.path(t.assign("X=v"), t.ast("ArithmExp", "$((X + 1))")))).toEqual([
            "value/REACHES",
            "transform/SON",
            "transform/SON",
        ]);
    });

    it("models arithmetic assignments and reads", () => {
        const t = sh("N=1\n((N++))\nlet M=N*2\necho $M");
        expect(t.kinds(t.path(t.assign("N=1"), t.read("$M")))).toEqual([
            "value/REACHES",
            "transform/SON",
            "value/REACHES",
            "transform/SON",
            "value/SON",
            "value/REACHES",
        ]);
        // N++ redefines N: the first value reaches the later read only through the increment.
        expect(t.kinds(t.path(t.assign("N=1"), t.ast("Word", "N", 1)))).toEqual([
            "value/REACHES",
            "transform/SON",
            "value/REACHES",
        ]);
    });

    it("gives an external program printing to the log a stdout into the script's, but not a script or interpreter", () => {
        const t = sh("gh api repos/o/r/commits --jq '.[].commit.message'\npython3 tools/run.py\n./scripts/build.sh");
        const stdout = (code: string) =>
            t.h.out(t.command(code).id, "DECLARES").filter((n) => n.type === "StandardStream" && n.name === "stdout");
        const [o] = stdout("gh api repos/o/r/commits --jq '.[].commit.message'");
        expect(o).toBeDefined();
        expect(t.f.trace({ from: [o.id] }).paths.map((p) => p.nodes.at(-1)!.type)).toEqual(["StandardStream"]);
        expect(stdout("python3 tools/run.py")).toEqual([]);
        expect(stdout("./scripts/build.sh")).toEqual([]);
    });

    it("passes an encoder's input to its output (a reversible transform), captured or piped", () => {
        const t = sh('A=v\nS=$(printf "u:%s" "$A" | base64 -w0)\necho "$S"\necho "$A" | base64 -d > f.json');
        expect(t.kinds(t.path(t.assign("A=v"), t.read("$S"))!)).toContain("transform/FILTER");
        expect(t.path(t.assign("A=v"), t.sem("FileWrite", "> f.json").id)).not.toBeNull();
    });

    it("ends at eval, interpreters, dynamic commands, scripts and external commands", () => {
        const t = sh(
            [
                "X=v",
                'eval "$X"',
                'bash -c "$X"',
                'python3 tools/run.py "$X"',
                '"$CMD" "$X"',
                './scripts/build.sh "$X"',
                'source ./lib.sh "$X"',
                'curl -d "$X" https://x',
            ].join("\n")
        );
        const ends = t.f.trace({ from: [t.assign("X=v")] }).paths.map((p) => [p.end.kind, p.nodes.at(-1)!.name]);
        expect(ends.sort()).toEqual([
            ["dynamic-command", null],
            ["eval", "bash"],
            ["eval", "eval"],
            ["external-command", "curl"],
            ["unresolved-script", "./scripts/build.sh"],
            ["unresolved-script", "source"],
            ["unsupported-language", "python3"],
        ]);
        const cmd = (name: string) => t.shell[0].commands.find((c) => c.name === name)!;
        expect(cmd("python3")).toMatchObject({ kind: "interpreter", language: "python3", path: "tools/run.py" });
        expect(t.h.props(t.command('python3 tools/run.py "$X"'))).toMatchObject({
            kind: "interpreter",
            language: "python3",
            path: "tools/run.py",
            args: ["tools/run.py", null],
        });
        expect(cmd("source")).toMatchObject({ kind: "source", path: "./lib.sh" });
        expect(cmd("./scripts/build.sh")).toMatchObject({ kind: "script", path: "./scripts/build.sh" });
        expect(cmd("bash")).toMatchObject({ kind: "script", evaluates: true, path: null });
        expect(t.shell[0].commands.find((c) => c.kind === "dynamic")!.name).toBeNull();
    });

    it("gives $? the exit status as its origin and unknown variables their own end", () => {
        const t = sh('false\necho "$? $UNSET"');
        expect(t.origins(t.read("$?"))).toEqual(["status ShellParameter"]);
        expect(t.origins(t.ast("DblQuoted", '"$? $UNSET"'))).toEqual([
            "constant  ",
            "status ShellParameter",
            "unknown-variable $UNSET",
        ]);
        expect(t.shell[0].free).toEqual([
            {
                name: "UNSET",
                node: t.read("$UNSET"),
                site: null,
                process: t.shell[0].process,
                command: t.command('echo "$? $UNSET"').id,
            },
        ]);
    });

    it("records static working-directory changes, not leaking out of subshells", () => {
        const t = sh('make\ncd sub\nmake\n(cd other; make)\nmake\npushd ../x\nmake\npopd\nmake\ncd "$D"\nmake');
        const cwds = t.shell[0].commands.filter((c) => c.name === "make").map((c) => c.cwd);
        expect(cwds).toEqual([["."], ["sub"], ["sub/other"], ["sub"], ["sub", "x"], ["sub"], "unknown"]);
        expect(t.h.props(t.command("make", 1)).cwd).toEqual(["sub"]);
        expect(t.h.props(t.command("make")).cwd).toBeUndefined();
    });

    it("records exports, set -e and pipefail", () => {
        const t = sh("set -euo pipefail\nexport A=1\nB=2\ndeclare -x C=3\nexport B\nnode x.js");
        expect(t.h.props(t.h.one("ShellProcess"))).toMatchObject({ kind: "script", errexit: true, pipefail: true });
        const node = t.shell[0].commands.find((c) => c.name === "node")!;
        expect(Object.keys(node.env)).toEqual(["A", "B", "C"]);
        expect(node.env.B).toEqual({ defs: [t.assign("B=2")], inherited: false });
        expect(t.shell[0].exported).toEqual(["A", "B", "C"]);
        for (const n of ["A", "B", "C"]) expect(t.h.props(t.h.one("ShellVariable", { name: n })).exported).toBe(true);
    });
});

describe("shell files and graph integrity", () => {
    const build = (sources: { path: string; text: string }[]) => {
        const r = buildGraph(sources, "x");
        return { ...r, ...tools(r.graph, sources) };
    };
    const files = [
        {
            path: "scripts/build.sh",
            text: [
                "set -e",
                'target="$1"',
                "build() {",
                '  local out="dist/$1"',
                '  echo "built $1" > "$out/BUILD"',
                "}",
                'build "$target"',
                'echo "target=$target" >> "$GITHUB_OUTPUT"',
                "",
            ].join("\n"),
        },
        { path: WF, text: yaml('V=$(git log -1)\necho "$V" | jq -r .x > out.json\nf() { g; }\ng() { f; }\nf') },
    ];
    const t = build(files);

    it("analyses a shell file: its parameters come from its invoker", () => {
        const file = t.shell.find((s) => s.file === "scripts/build.sh")!;
        expect(t.graph.node(file.process)).toMatchObject({ type: "ShellProcess", file: "scripts/build.sh" });
        expect(t.origins(t.read("$target"))).toEqual(["caller ShellParameter"]);
        const p = t.path(t.read("$1"), t.sem("FileWrite", '> "$out/BUILD"').id)!;
        // $1 -> target -> build's $1 (call entry) -> "built $1" -> echo's stdout -> the file.
        expect(t.kinds(p)).toEqual([
            "value/SON",
            "value/SON",
            "value/SON",
            "value/REACHES",
            "value/SON",
            "value/SON",
            "value/ARGUMENT",
            "value/REACHES",
            "interpolate/SON",
            "value/SON",
            "value/ARGUMENT",
            "value/STDOUT",
        ]);
        expect(p.edges[6]).toMatchObject({ call: "enter", site: t.command('build "$target"').id });
        // The local `out` selects the file written to.
        expect(t.kinds(t.path(t.assign('out="dist/$1"'), p.nodes.at(-1)!.id))).toEqual([
            "value/REACHES",
            "interpolate/SON",
            "value/SON",
            "selector/REDIRECT",
        ]);
        expect(t.h.props(t.sem("FileWrite", '>> "$GITHUB_OUTPUT"')).target).toMatch(/^RunnerVariable_/);
        expect(file.free.map((x) => x.name)).toEqual(["GITHUB_OUTPUT"]);
    });

    it("connects only allowed node types, with kind, certainty and via, and call sites at shell commands", () => {
        for (const e of t.graph.edges) {
            if (e.rel !== "FLOWS_TO") continue;
            const [a, b] = [t.graph.node(e.from), t.graph.node(e.to)];
            expect(ALLOWED).toContain(`${a.layer}:${a.type} -> ${b.layer}:${b.type}`);
            const p = JSON.parse(e.props!);
            expect(p.kind && p.certainty && p.via).toBeTruthy();
            if (p.call && a.language === "bash") expect(t.graph.node(p.site).type).toBe("ShellCommand");
        }
        for (const n of t.graph.nodes.values())
            if (n.layer === "semantic" && n.language === "bash") {
                const [d] = t.h.out(n.id, "DERIVED_FROM");
                expect([d.language, d.layer, d.startOffset, d.endOffset]).toEqual([
                    "bash",
                    "ast",
                    n.startOffset,
                    n.endOffset,
                ]);
            }
    });

    it("is deterministic, and every trace terminates", () => {
        const again = buildGraph([...files], "x").graph;
        expect([...again.nodes.keys()]).toEqual([...t.graph.nodes.keys()]);
        expect(again.edges).toEqual(t.graph.edges);
        for (const n of t.graph.nodes.values()) {
            if (n.language !== "bash") continue;
            expect(t.f.trace({ from: [n.id] }).incomplete.filter((x) => !/recursive/.test(x.reason))).toEqual([]);
            t.f.trace({ to: [n.id] });
        }
        // Mutually recursive functions: summaries stabilise without a limit diagnostic.
        expect(t.h.all("Diagnostic").filter((d) => d.name === "SHELL_ANALYSIS_LIMIT")).toEqual([]);
    });
});
