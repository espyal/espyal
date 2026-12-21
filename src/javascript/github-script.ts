// actions/github-script v9.0.0 (Phase 7, Stage 3): the `script` input of a step whose `uses:` resolves to the summary
// (src/actions, resolveAction) is JavaScript, parsed with the Phase 6 frontend and analysed with every other module.
// Facts: Phase 7 action sources GS1–GS17, R1–R11 and the Supplement (S2: the bundled toolkit). Two halves:
//   - embeddedScripts (before the JavaScript analysis, which must see every module at once so a script's require() of
//     a repository module links): each script scalar becomes a module keyed by the scalar (file = its id until
//     buildGraph relocates the rows, so module-keyed state never mixes two scripts of one YAML file), its `${{ }}` sites
//     masked by same-length placeholders and turned into Interpolations (GS8, R10);
//   - bindGithubScript (after the GitHub Actions pass made the steps, arguments and expressions): the step EXECUTES the
//     Module, each site's Expression flows into its Interpolation (channel source-text, entering at the step: one module
//     per scalar, its invocations kept apart by call site like its env and records), and the top-level returns into
//     the result the wrapper writes with core.setOutput('result', …) (GS5) for the runner layer (runner-adapter.ts).
// The step's environment, INPUT_ variables and runner operations are bound as for a local JavaScript action
// (binding.ts, runner-adapter.ts), with the step as the invocation site. Other versions and refs stay opaque.
import { locator, type Graph, type Loc } from "../graph.js";
import { nodeId } from "../schema.js";
import { YamlView } from "../yaml/view.js";
import { resolveAction } from "../actions/registry.js";
import { mapSpan, align, scan, type Precision } from "../gha/expressions.js";
import { isActionPath, isWorkflowPath, type GhaFile } from "../gha/semantics.js";
import type { JsAnalysis } from "./dataflow.js";
import { ingestEmbedded, LANGUAGE, type JsFileResult } from "./frontend.js";
import { summaryOf } from "./semantics.js";

const locOf = (n: Loc): Loc => ({
    startOffset: n.startOffset,
    endOffset: n.endOffset,
    line: n.line,
    col: n.col,
    endLine: n.endLine,
    endCol: n.endCol,
});
/** The AST nodes whose value a site's text becomes part of: a string, a template, a name (code), a regular expression,
 * a number. */
const CARRIERS = new Set(["StringLiteral", "TemplateLiteral", "Identifier", "RegExpLiteral", "NumericLiteral"]);
/** @actions/core's file-command delimiter (R11), as static text (node-models.ts writes the same). */
const DELIMITER = "ghadelimiter_<uuid>";

/** The text with each site masked by a same-length placeholder: identifier characters, which parse as a name in code
 * and as text in strings, templates (no `${` or backquote), regular expressions and comments; digits after a number's
 * digits (`1${{ x }}`, `1.${{ x }}`), where `_` would be a numeric separator or a name directly after a number (both
 * syntax errors). One pass (sites are sorted and disjoint; a placeholder is identifier characters either way). */
function maskSites(value: string, spans: readonly { start: number; end: number }[]) {
    const chars = value.split("");
    const inSpan = new Uint8Array(value.length);
    for (const sp of spans) inSpan.fill(1, sp.start, sp.end);
    // run[i]: where the run of identifier characters ending just before offset i starts.
    const run = new Int32Array(value.length + 1);
    for (let i = 0; i < value.length; i++) run[i + 1] = inSpan[i] || /[\w$]/.test(value[i]) ? run[i] : i + 1;
    for (const sp of spans) {
        const dot = !inSpan[sp.start - 1] && value[sp.start - 1] === ".";
        const p = dot ? sp.start - 1 : sp.start;
        const k = run[p];
        // `1.5.${{ x }}`: the dot after a fraction is a member access, a name follows.
        const number = k < p && /[0-9]/.test(chars[k]) && !(dot && chars[k - 1] === ".");
        chars.fill(number ? "0" : "_", sp.start, sp.end);
    }
    return chars.join("");
}

/** Parse the script of every step that runs actions/github-script at a ref the v9.0.0 summary covers. */
export function embeddedScripts(g: Graph, files: GhaFile[]): JsFileResult[] {
    const v = new YamlView(g);
    const out: JsFileResult[] = [];
    const done = new Set<string>(); // a scalar reached twice (a YAML alias) is one module
    for (const f of files) {
        const workflow = isWorkflowPath(f.path);
        if (!workflow && !isActionPath(f.path)) continue;
        const doc = f.documents[0];
        if (!doc || f.errorDocs.has(0)) continue; // as githubActions: no semantics for a document with errors
        const root = v.root(doc);
        const loc = locator(f.text);
        const lists = workflow
            ? v.entries(v.get(root, "jobs")?.value ?? null).map((j) => v.get(j.value, "steps")?.value ?? null)
            : [v.get(v.get(root, "runs")?.value ?? null, "steps")?.value ?? null];
        for (const step of lists.flatMap((l) => v.items(l))) {
            const uses = v.str(v.get(step, "uses")?.value ?? null);
            const res = uses === null ? null : resolveAction(uses);
            if (res?.resolution !== "summary" || !res.model.embedded) continue;
            const e = res.model.embedded;
            // Input names match case-insensitively, as the runner's (R3); the last duplicate key wins.
            const scalar = v
                .entries(v.get(step, "with")?.value ?? null)
                .findLast((x) => x.key?.toLowerCase() === e.input)?.value;
            const n = scalar && v.isScalar(scalar) ? g.node(scalar) : null;
            if (!n || n.value === null || done.has(n.id)) continue;
            done.add(n.id);
            const value = n.value;
            const raw = f.text.slice(n.startOffset!, n.endOffset!);
            const m = align(value, raw);
            const map = (a: number, b: number) => {
                const r = mapSpan(value, raw, m, a, b);
                return r
                    ? { loc: loc(n.startOffset! + r.start, n.startOffset! + r.end), precision: r.precision }
                    : { loc: locOf(n), precision: "scalar" as Precision };
            };
            // As the expression pass: an unclosed `${{` runs to the end of the value (same indexes as HAS_EXPRESSION).
            const spans = scan(value).map((x) => ({ start: x.start, end: x.end < 0 ? value.length : x.end }));
            const model = nodeId("ActionModel", "github-actions", res.model.action, res.model.version);
            out.push(
                ingestEmbedded(g, {
                    text: maskSites(value, spans),
                    fileId: nodeId("File", f.path),
                    map,
                    embedded: {
                        owner: n.id,
                        path: f.path,
                        format: "github-script",
                        parameters: e.parameters,
                        props: {
                            wrapper: res.model.version,
                            source: "summary",
                            model,
                            rule: ["GS1", "GS2"],
                            match: res.match,
                            certainty: res.certainty,
                        },
                        spans,
                    },
                })
            );
        }
    }
    return out;
}

/** Bind each parsed script to the step(s) running it (after githubActions and the YAML data flow); `scripts`: every
 * embedded script, parsed or not. */
export function bindGithubScript(g: Graph, js: JsAnalysis, scripts: JsFileResult[]) {
    const v = new YamlView(g);
    const embedded = js.modules.filter((m) => m.semantics.result.embedded);
    if (!scripts.length) return;
    // The `with:` Arguments by the scalar holding their value, and the site declaring each.
    const args = new Map<string, string[]>();
    const site = new Map<string, string>();
    for (const e of g.edges) {
        if (e.rel === "DECLARES" && g.node(e.to).type === "Argument") site.set(e.to, e.from);
        if (e.rel !== "DERIVED_FROM" || g.node(e.from).type !== "Argument" || g.props(e.from).kind !== "with") continue;
        const [val] = g.out(e.to, "HAS_VALUE");
        const scalar = val ? v.deref(val.to) : null;
        if (scalar) args.set(scalar, [...(args.get(scalar) ?? []), e.from]);
    }
    // A script with a fatal syntax error has no module: its Argument says why (the step runs code that would fail to
    // compile, GS1, GS9; its JS_SYNTAX Diagnostic is in the YAML file).
    for (const r of scripts)
        if (r.root === null)
            for (const arg of args.get(r.embedded!.owner) ?? [])
                g.nodes.get(arg)!.props = JSON.stringify({
                    ...g.props(arg),
                    parseError: r.errors[0]?.message ?? r.notParsed,
                });
    for (const m of embedded) {
        const e = m.semantics.result.embedded!;
        const program = m.semantics.root.id;
        const steps: { step: string; arg: string }[] = [];
        for (const arg of args.get(e.owner) ?? []) {
            const step = site.get(arg)!;
            const call = g.out(step, "CALLS_ACTION")[0];
            if (!call || JSON.parse(call.props ?? "{}").model !== e.props.model) continue;
            steps.push({ step, arg });
            g.addEdge("CONTAINS", arg, program);
            // As a run step EXECUTES its Script: the step runs the script's code (GS1, GS12: in the action's process).
            g.addEdge("EXECUTES", step, m.module, {
                key: "script",
                props: { ...summaryOf(e, ["GS1", "GS12"]), match: e.props.match, certainty: e.props.certainty },
            });
            // GS8 / R10: each `${{ }}` is substituted into the source text before the script is compiled. The
            // substitution is the step's (R1: each step evaluates its own expressions): the edge enters the script's
            // process at the step, as its environment and INPUT_ variables do (binding.ts) and as its records leave it
            // (runner-adapter.ts), so the call-string traversal keeps the steps sharing one script (a YAML alias)
            // apart, and a composite action's `${{ inputs.x }}` stays in its invocation.
            for (const h of g.out(arg, "HAS_EXPRESSION")) {
                const ip = e.sites.get(h.idx!);
                if (!ip || g.props(h.to).error !== undefined) continue; // a failed expression is not evaluated
                g.addEdge("FLOWS_TO", h.to, ip, {
                    props: {
                        kind: "interpolate",
                        certainty: "definite",
                        via: "INTERPOLATES",
                        channel: "source-text",
                        call: "enter",
                        site: step,
                        ...summaryOf(e, ["GS8", "R10"]),
                    },
                });
                // A script shared by several steps (a YAML alias): each step's expression.
                const prev = g.props(ip).expression as string | string[] | undefined;
                const expression = prev === undefined ? h.to : [...[prev].flat(), h.to];
                g.nodes.get(ip)!.props = JSON.stringify({ ...g.props(ip), expression });
            }
        }
        if (steps.length) bindResult(m, steps);
        // The spliced text becomes part of the value of the string, template, name or number it lands in (when that
        // value flows on: after the result edges, so a directly returned literal counts); a comment's text is no value.
        const byId = e.sites.size ? new Map(m.semantics.result.nodes.map((n) => [n.id, n])) : null;
        for (const ip of e.sites.values()) {
            const node = byId!.get(g.out(ip, "DERIVED_FROM")[0].to);
            const carrier = node?.type === "TemplateElement" ? node.parent! : node;
            if (!carrier || !CARRIERS.has(carrier.type) || !g.out(carrier.id, "FLOWS_TO").length) continue;
            g.addEdge("FLOWS_TO", ip, carrier.id, {
                props: {
                    kind: "interpolate",
                    certainty: "definite",
                    via: "SPLICES",
                    channel: "source-text",
                    ...summaryOf(e, ["GS8", "R10"]),
                },
            });
        }
    }

    /** GS5: the result node of a script the steps run, fed by its top-level returns. */
    function bindResult(m: (typeof embedded)[number], steps: { step: string; arg: string }[]) {
        const e = m.semantics.result.embedded!;
        const program = m.semantics.root.id;
        // GS5: the wrapper encodes the returned value per result-encoding (`json`: JSON.stringify, the default;
        // `string`: String) and writes it with core.setOutput('result', …). A non-static encoding: either.
        const encodings = new Set(
            steps.map(({ step }) => {
                const a = g
                    .out(step, "DECLARES")
                    .find(
                        (x) =>
                            g.node(x.to).type === "Argument" && g.node(x.to).name?.toLowerCase() === "result-encoding"
                    );
                if (!a) return "json";
                const val = g.out(a.to, "DERIVED_FROM")[0].to;
                const text = v.str(v.deref(g.out(val, "HAS_VALUE")[0]?.to ?? null));
                return text === "json" || text === "string" ? text : "?";
            })
        );
        const encoding = encodings.size === 1 && !encodings.has("?") ? [...encodings][0] : null;
        const many = e.returns.size + (e.completes ? 1 : 0) > 1;
        const none =
            encoding === "json" ? "''" : encoding === "string" ? "'undefined'" : "'' (json) or 'undefined' (string)";
        const result = g.addNode({
            id: nodeId("FileWrite", LANGUAGE, program, "result"),
            layer: "semantic",
            language: LANGUAGE,
            type: "FileWrite",
            file: m.file,
            loc: locOf(g.node(program)),
            name: "GITHUB_OUTPUT",
            props: {
                api: "core.setOutput('result')",
                append: true,
                base: "runner-file",
                path: "GITHUB_OUTPUT",
                output: "result",
                encoding: encoding ?? ["json", "string"],
                // GS5: a body that completes without a return gives undefined, encoded as this constant.
                noReturn: e.completes ? none : undefined,
                ...summaryOf(e, ["GS5", "R11"]),
            },
        });
        g.addEdge("DERIVED_FROM", result, program);
        for (const r of [...e.returns].sort())
            g.addEdge("FLOWS_TO", r, result, {
                props: {
                    kind: "transform",
                    certainty: many || !encoding ? "possible" : "definite",
                    via: "RESULT",
                    encoding: encoding ?? undefined,
                    ...summaryOf(e, ["GS5"]),
                },
            });
    }
}

/** The runner-file append of a script's result (GS5), last among the step's operations; null: no result node. The
 * record's value is the result node (the returned values flow in; a body that completes without a return gives the
 * constant its props name: an origin of its own in the traversal). */
export function resultContent(g: Graph, program: string) {
    const id = nodeId("FileWrite", LANGUAGE, program, "result");
    if (!g.nodes.has(id)) return null;
    return {
        node: id,
        content: [
            { text: `result<<${DELIMITER}\n` },
            { value: id, delimited: true as const },
            { text: `\n${DELIMITER}\n` },
        ],
    };
}
