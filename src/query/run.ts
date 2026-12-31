// Rule execution: selectors by read-only Cypher, flow by the context-sensitive FlowGraph traversal, findings built
// from the graph and returned (never written to the database). One database serves any number of rule sets.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FlowGraph, type FlowPath, type PathEdge, type TraceResult } from "../flow.js";
import { generate, type GenerateOptions } from "../generate.js";
import { META, NODE } from "../schema.js";
import { GraphDb } from "../store.js";
import {
    CERTAINTIES,
    QUERY_API,
    type Certainty,
    type Confidence,
    type EsqAnnotation,
    type EsqBlock,
    type EsqContext,
    type EsqFinding,
    type EsqFlowRule,
    type EsqGraphRule,
    type EsqLocation,
    type EsqModel,
    type EsqPathEdge,
    type EsqResult,
    type EsqRule,
    type EsqSelector,
    type EsqUnknown,
    type Status,
    type UncertaintyKind,
} from "./api.js";
import { isChainRule, resolveChains } from "./chains.js";
import { cypherParams, list, queries, ruleMeta, ruleSelectors } from "./validate.js";

const VERSION = (
    JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }
).version;
const RANK: Record<Certainty, number> = { definite: 0, conditional: 1, possible: 2 };
const DEFAULTS = { maxDepth: 100, maxCallDepth: 8, maxStates: 2_000_000, maxFindings: 1_000 };
const MAX_WITNESSES = 16; // paths tried per (source, sink) when an exclusion that reads `$path` drops the first

/**
 * The confidence table, the only place confidence and status are decided. Status is `confirmed` (a modelled violation
 * on complete evidence) unless a row below says `possible` (it depends on incomplete or alternative analysis).
 * Confidence is the lowest cap of the rows that apply (`high` with none); then each `guard` lowers it one level, never
 * below `low`. Severity is never touched. Rows `conditional` and `summary` are recorded but cap nothing: a path guarded
 * by an `if:` is still a modelled flow (the condition is reported), and an action summary of a pinned revision or tag
 * is modelled evidence (provenance says `summary`).
 *
 * | Uncertainty        | Cap    | Status    | Why                                                                     |
 * | ------------------ | ------ | --------- | ----------------------------------------------------------------------- |
 * | `possible`         | low    | possible  | the path (or graph fact) holds only on some interpretations             |
 * | `truncated`        | low    | possible  | a bound or refusal was hit on the path, or the rule's state budget ran out |
 * | `major-line`       | medium | possible  | an action summary matched by major tag, or a member not at every tag    |
 * | `unknown-caller`   | medium | possible  | the path returns to a caller the traversal does not know                |
 * | `assumed-checkout` | medium | possible  | a repository file is assumed to be in the workspace as in the snapshot  |
 * | `any-caller`       | medium | possible  | the location runs in a local action or reusable workflow; its triggers are those of every local caller |
 * | `conditional`      | -      | confirmed | the path holds only under a condition (an `if:`)                        |
 * | `summary`          | -      | confirmed | an edge rests on an action summary, not on analysed code                |
 * | `guard`            | -1     | unchanged | an interceptor found a guard or check without declaring it a barrier    |
 */
export const CONFIDENCE: Record<UncertaintyKind, { cap: Confidence | null; possible: boolean }> = {
    possible: { cap: "low", possible: true },
    truncated: { cap: "low", possible: true },
    "major-line": { cap: "medium", possible: true },
    "unknown-caller": { cap: "medium", possible: true },
    "assumed-checkout": { cap: "medium", possible: true },
    "any-caller": { cap: "medium", possible: true },
    conditional: { cap: null, possible: false },
    summary: { cap: null, possible: false },
    guard: { cap: null, possible: false },
};
const LEVELS: Confidence[] = ["high", "medium", "low"];
export function confidence(u: { kind: UncertaintyKind }[]): { confidence: Confidence; status: Status } {
    const capped = Math.max(0, ...u.map((x) => LEVELS.indexOf(CONFIDENCE[x.kind].cap ?? "high")));
    const guards = u.filter((x) => x.kind === "guard").length;
    return {
        confidence: LEVELS[Math.min(2, capped + guards)],
        status: u.some((x) => CONFIDENCE[x.kind].possible) ? "possible" : "confirmed",
    };
}

/** A graph to run rules on: its database and, for flow rules, its flow graph (built from the database if absent). */
export type QueryTarget = { db: GraphDb; flow?: FlowGraph };

export type RunOptions = {
    /** The pack the rules come from, recorded in the result. */
    pack?: { name: string; version: string };
    /** Ids of the rules whose findings are reported (default: all). The others run only because a reported rule
     * names them in `after`. */
    report?: string[];
    /** Filled with the time spent searching (selectors, traversal, annotations) and building findings. */
    timings?: {
        analysisMs: number;
        normalizationMs: number;
        /** Part of `analysisMs`: following findings to what they lead to. */ chainMs?: number;
    };
};

/** Build the graph of the repository at `dir` in memory, with its in-memory database (nothing written to disk).
 * Close `db` when done. `options`: limits of the commands that configuration files define, and the repository's
 * settings on GitHub. */
export async function openRepository(
    dir: string,
    options: GenerateOptions = {}
): Promise<QueryTarget & { db: GraphDb; flow: FlowGraph }> {
    const { sources, graph, summary } = generate(dir, options);
    const db = await GraphDb.memory(graph, sources, { generator: `espyal ${VERSION}`, files: summary.files });
    return { db, flow: FlowGraph.fromGraph(graph) };
}

/** Rules whose results are findings. */
type Detection = EsqGraphRule | EsqFlowRule;
type Row = { id: string; kind?: string; certainty?: Certainty; evidence?: string[]; anchor?: string };
type Q = Record<string, unknown>;
const str = (x: unknown) => (x === null || x === undefined ? null : String(x));
const num = (x: unknown) => (x === null || x === undefined ? null : Number(x));
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Compile every query of `rules` against `db` (no rows are read). Problems as `rule: where: message`. */
export async function checkCypher(db: GraphDb, rules: EsqRule[]): Promise<string[]> {
    const errors: string[] = [];
    const seen = new Set<string>();
    const check = async (q: string, at: string) => {
        if (seen.has(q)) return;
        seen.add(q);
        const e = await db.check(q);
        if (e) errors.push(`${at}: ${e}`);
    };
    const visit = async (s: EsqSelector, at: string) => {
        for (const q of queries(s)) await check(q, at);
        for (const [k, u] of Object.entries(s.uses ?? {})) await visit(u, `${at}.uses.${k}`);
    };
    for (const r of rules) {
        for (const [i, s] of ruleSelectors(r).entries()) await visit(s, `${r.id}: selector ${i}`);
        for (const [i, q] of (r.interceptors ?? []).entries()) await check(q, `${r.id}: interceptors[${i}]`);
        for (const [i, q] of (r.exclusions ?? []).entries()) await check(q, `${r.id}: exclusions[${i}]`);
    }
    return errors;
}

/** The triggers whose state the repository's settings decide, by workflow. */
type Triggers = Map<string, { id: string; allowed: string; block: Omit<EsqBlock, "location"> }[]>;

/** Run `rules` over a graph, then follow what their findings lead to when there are capability or consequence rules
 * (chains.ts). */
export async function runRules(
    target: QueryTarget | GraphDb,
    rules: EsqRule[],
    o: RunOptions = {}
): Promise<EsqResult> {
    const chained = rules.filter(isChainRule);
    const detection = rules.filter((r) => !isChainRule(r)) as Detection[];
    // Everything a chain may start from is needed here, reported or not.
    const every = await runDetection(target, detection, chained.length ? { ...o, report: undefined } : o);
    if (!chained.length) return every;
    const t0 = performance.now();
    const db = target instanceof GraphDb ? target : target.db;
    const c = await resolveChains(db, rules, every.findings, new Set(every.errors.map((e) => e.ruleId)));
    if (o.timings) {
        o.timings.chainMs = performance.now() - t0;
        o.timings.analysisMs += o.timings.chainMs;
    }
    const report = (id: string) => !o.report || o.report.includes(id);
    const mine = <T extends { ruleId: string }>(xs: T[]) => xs.filter((x) => report(x.ruleId));
    return {
        ...every,
        rules: [...every.rules, ...chained.map(ruleMeta)].filter((r) => report(r.id)).sort((a, b) => cmp(a.id, b.id)),
        findings: mine(every.findings),
        capabilities: mine(c.capabilities),
        sinks: mine(c.sinks),
        chains: mine(c.chains),
        unknowns: [...mine(every.unknowns), ...c.unknowns],
        errors: [...every.errors, ...c.errors],
    };
}

/** Run the detection rules: findings, opaque and truncated flows, and the rules that failed. Deterministic. Where the
 * repository's settings block a trigger, the rules that look at triggers run a second time without it: a finding that is
 * gone then is marked `blockedBy`, and stays in the result. */
async function runDetection(target: QueryTarget | GraphDb, rules: Detection[], o: RunOptions = {}): Promise<EsqResult> {
    const t: QueryTarget = target instanceof GraphDb ? { db: target } : { ...target };
    const [node] = await t.db.query(
        `MATCH (s:${NODE} {type: 'RepositorySettings'}) RETURN s.name AS name, s.props AS props`
    );
    if (!node) return (await runPass(t, rules, o)).result;
    const settings = JSON.parse(String(node.props)) as { checkedAt: string; visibility?: string };
    const triggers: Triggers = new Map();
    for (const r of await t.db.query(
        `MATCH (w:${NODE})-[:HAS_TRIGGER]->(t:${NODE}) RETURN w.id AS w, t.id AS id, t.name AS event, t.props AS props`
    )) {
        const p = JSON.parse(String(r.props ?? "{}")) as { allowed?: string; source?: string; detail?: string };
        const block = {
            event: String(r.event),
            source: p.source ?? "unknown",
            detail: p.detail ?? "",
            checkedAt: settings.checkedAt,
        };
        const list = triggers.get(String(r.w)) ?? [];
        triggers.set(String(r.w), [...list, { id: String(r.id), allowed: p.allowed ?? "unknown", block }]);
    }
    // A default that may apply is worth a note, but hides nothing.
    const notes = new Map(
        [...triggers].map(([w, ts]) => [
            w,
            settings.visibility === "public"
                ? ts
                      .filter((x) => x.block.event === "pull_request_target" && x.allowed === "unknown")
                      .map((x) => ({ id: x.id, kind: "setting", text: x.block.detail }))
                : [],
        ])
    );
    const all = await runPass(t, rules, o, { notes });
    const result = { ...all.result, settings: { repository: String(node.name), checkedAt: settings.checkedAt } };
    const blocked = [...triggers.values()].flat().filter((x) => x.allowed === "no");
    if (!blocked.length) return result;

    const affected = new Set(rules.filter((r) => /\bHAS_TRIGGER\b/.test(JSON.stringify(r))).map((r) => r.id));
    for (let n = -1; n !== affected.size;) {
        n = affected.size;
        for (const r of rules) if (r.after?.some((a) => affected.has(a))) affected.add(r.id);
    }
    const needed = new Set<string>();
    const need = (id: string) => {
        if (needed.has(id)) return;
        needed.add(id);
        rules.find((r) => r.id === id)?.after?.forEach(need);
    };
    affected.forEach(need);
    const live = await runPass(
        t,
        rules.filter((r) => needed.has(r.id)),
        { report: [...affected].filter((id) => !o.report || o.report.includes(id)) },
        { notes, live: true }
    );
    const again = new Map(live.result.findings.map((f) => [f.dedupKey, f]));
    const failed = new Set(live.result.errors.map((e) => e.ruleId)); // nothing is concluded from a rule that failed
    const at = await t.db.query(
        `MATCH (t:${NODE}) WHERE t.id IN $ids RETURN t.id AS id, t.name AS name, t.file AS file, t.line AS line, t.col AS col, t.endLine AS endLine, t.endCol AS endCol`,
        { ids: blocked.map((x) => x.id) }
    );
    const located = new Map(
        at.map((n) => [
            String(n.id),
            {
                node: String(n.id),
                type: "Trigger",
                name: str(n.name),
                file: str(n.file),
                startLine: num(n.line),
                startCol: num(n.col) === null ? null : num(n.col)! + 1,
                endLine: num(n.endLine),
                endCol: num(n.endCol) === null ? null : num(n.endCol)! + 1,
            } satisfies EsqLocation,
        ])
    );
    const findings = result.findings.map((f) => {
        const reached = (all.reached.get(f.dedupKey) ?? []).flatMap((w) => triggers.get(w) ?? []);
        const dead = reached.length > 0 && reached.every((x) => x.allowed === "no");
        const gone = affected.has(f.ruleId) && !failed.has(f.ruleId) && !again.has(f.dedupKey);
        if (!dead && !gone) return again.get(f.dedupKey) ?? f;
        const own = reached.filter((x) => x.allowed === "no");
        const by = (own.length ? own : blocked).map((x) => ({ ...x.block, location: located.get(x.id)! }));
        return { ...f, blockedBy: by.sort((a, b) => cmp(a.location.node, b.location.node)) };
    });
    // Without the blocked trigger, a rule may see what it had excused because of it.
    const before = new Set(findings.map((f) => f.dedupKey));
    findings.push(...live.result.findings.filter((f) => !before.has(f.dedupKey)));
    if (o.timings) {
        o.timings.analysisMs += live.timings.analysisMs;
        o.timings.normalizationMs += live.timings.normalizationMs;
    }
    return { ...result, findings: findings.sort(byPlace) };
}

/** The result without the findings that the repository's settings block, and how many there were. */
export function hideBlocked(r: EsqResult): EsqResult {
    const findings = r.findings.filter((f) => !f.blockedBy);
    if (!r.settings) return r;
    const hidden = new Set(r.findings.filter((f) => f.blockedBy).map((f) => f.id));
    const shown = <T extends { findingId: string }>(xs: T[]) => xs.filter((x) => !hidden.has(x.findingId));
    return {
        ...r,
        findings,
        hiddenFindings: hidden.size,
        ...(r.capabilities && { capabilities: shown(r.capabilities) }),
        ...(r.chains && { chains: shown(r.chains) }),
    };
}

const byPlace = (a: EsqFinding, b: EsqFinding) =>
    cmp(a.location.file ?? "\uffff", b.location.file ?? "\uffff") ||
    (a.location.startLine ?? 0) - (b.location.startLine ?? 0) ||
    (a.location.startCol ?? 0) - (b.location.startCol ?? 0) ||
    cmp(a.ruleId, b.ruleId) ||
    cmp(a.id, b.id);

type Note = { id: string; kind: string; text: string };

/** One run of the rules. `live`: with only the triggers no setting blocks. `notes`: rows added to the annotations of
 * findings in a workflow. `reached`: the workflows each finding runs in, by its key. */
async function runPass(
    target: QueryTarget,
    rules: Detection[],
    o: RunOptions,
    { live = false, notes: settingNotes = new Map<string, Note[]>() } = {}
): Promise<{
    result: EsqResult;
    reached: Map<string, string[]>;
    timings: { analysisMs: number; normalizationMs: number };
}> {
    const db = {
        query: (q: string, params?: Record<string, unknown>) =>
            target.db.query(live ? q.replace(/\bHAS_TRIGGER\b/g, "LIVE_TRIGGER") : q, params),
    };
    const reached = new Map<string, string[]>();
    const t0 = performance.now();
    let normalizing = 0;
    const [{ v: schema } = { v: null }] = await db.query(
        `MATCH (m:${META} {key: 'schemaVersion'}) RETURN m.value AS v`
    );

    // Selectors memoised by identity (shared selectors arrive as one object), then by content; apart per `$flagged`
    // binding (a chained rule's), which changes their rows.
    const memos = new Map<string, { byObj: Map<object, Promise<Row[]>>; byText: Map<string, Promise<Row[]>> }>();
    const evaluate = (s: EsqSelector, flagged?: string[]): Promise<Row[]> => {
        const f = flagged ? JSON.stringify(flagged) : "";
        let m = memos.get(f);
        if (!m) memos.set(f, (m = { byObj: new Map(), byText: new Map() }));
        let p = m.byObj.get(s);
        if (!p) {
            const key = JSON.stringify(s);
            p = m.byText.get(key) ?? select(s, flagged);
            m.byText.set(key, p);
            m.byObj.set(s, p);
        }
        return p;
    };
    const run = (q: string, all: Q) => {
        const named = Object.fromEntries(cypherParams(q).map((p) => [p, all[p]]));
        return db.query(q, Object.keys(named).length ? named : undefined);
    };
    const select = async (s: EsqSelector, flagged?: string[]): Promise<Row[]> => {
        const params: Q = { flagged };
        for (const [k, u] of Object.entries(s.uses ?? {})) {
            const ids = (await evaluate(u, flagged)).map((r) => r.id);
            if (!ids.length) return [];
            params[k] = ids;
        }
        const rows = new Map<string, Row>();
        for (const q of queries(s))
            for (const r of await run(q, params)) {
                if (typeof r.id !== "string") throw new Error("a selector query must RETURN id (a node id)");
                if (rows.has(r.id)) continue;
                const row: Row = { id: r.id };
                if (r.kind != null) row.kind = String(r.kind);
                if (r.certainty != null) {
                    if (!CERTAINTIES.includes(r.certainty as Certainty))
                        throw new Error(`certainty column: '${String(r.certainty)}' is not ${CERTAINTIES.join(" | ")}`);
                    row.certainty = r.certainty as Certainty;
                }
                // Sorted and distinct: collect() has no order, so the database's plan would otherwise decide the output.
                if (r.evidence != null) row.evidence = [...new Set((r.evidence as unknown[]).map(String))].sort();
                if (r.anchor != null) row.anchor = String(r.anchor);
                rows.set(r.id, row);
            }
        return [...rows.values()].sort((a, b) => cmp(a.id, b.id));
    };
    const union = async (ss: EsqSelector[], flagged?: string[]) => {
        const m = new Map<string, Row>();
        for (const s of ss) for (const r of await evaluate(s, flagged)) if (!m.has(r.id)) m.set(r.id, r);
        return m;
    };

    // Node rows by id (locations, offsets for context), cached for the run.
    const nodes = new Map<string, Q>();
    const fetch = async (ids: string[]) => {
        const missing = [...new Set(ids)].filter((id) => !nodes.has(id));
        if (missing.length)
            for (const r of await db.query(
                `MATCH (n:${NODE}) WHERE n.id IN $ids RETURN n.id AS id, n.type AS type, n.name AS name, n.file AS file, n.line AS line, n.col AS col, n.endLine AS endLine, n.endCol AS endCol, n.startOffset AS s, n.endOffset AS e, n.props AS props`,
                { ids: missing }
            ))
                nodes.set(r.id as string, r);
    };
    const loc = (id: string): EsqLocation => {
        const n = nodes.get(id);
        if (!n) throw new Error(`no node ${id}`);
        const line = num(n.line);
        const col = num(n.col);
        const endCol = num(n.endCol);
        return {
            node: id,
            type: String(n.type),
            name: str(n.name),
            file: str(n.file),
            startLine: line,
            startCol: col === null ? null : col + 1,
            endLine: num(n.endLine),
            endCol: endCol === null ? null : endCol + 1,
        };
    };
    const props = (id: string): Q => {
        const p = nodes.get(id)?.props;
        return p ? JSON.parse(p as string) : {};
    };
    // Workflow / Action, job and step around a node (by source range in its file), innermost first.
    const around = (id: string) =>
        db.query(
            `MATCH (a:${NODE} {id: $id}), (s:${NODE}) WHERE s.file = a.file AND s.type IN ['Workflow', 'Action', 'Job', 'Step'] AND s.startOffset <= a.startOffset AND s.endOffset >= a.endOffset RETURN s.id AS id, s.type AS type ORDER BY s.startOffset DESC`,
            { id }
        );
    const triggersOf = async (workflows: string[]) =>
        workflows.length
            ? (
                  await db.query(
                      `MATCH (w:${NODE})-[:HAS_TRIGGER]->(t:${NODE}) WHERE w.id IN $ids RETURN DISTINCT t.name AS name`,
                      { ids: workflows }
                  )
              )
                  .map((r) => String(r.name))
                  .sort()
            : [];
    // The execution context of a node: its workflow, job, step and triggers. A node inside a definition that local
    // steps or jobs invoke (CALLS_ACTION / CALLS_WORKFLOW) runs for any of them: the triggers are those of every
    // workflow that reaches it, transitively (`entry: any-caller`).
    const contexts = new Map<string, Promise<Omit<EsqContext, "callString">>>();
    const workflowsOf = new Map<string, string[]>(); // by anchor, filled with `contexts`
    const contextOf = (anchor: string) => {
        let p = contexts.get(anchor);
        if (!p) {
            p = (async () => {
                const rows = await around(anchor);
                await fetch(rows.map((r) => r.id as string));
                const c: Omit<EsqContext, "callString"> = { triggers: [] };
                for (const r of rows)
                    if (r.type !== "Action") {
                        const k = (r.type as string).toLowerCase() as "workflow" | "job" | "step";
                        c[k] ??= loc(r.id as string);
                    }
                const def = rows.find((r) => r.type === "Workflow" || r.type === "Action");
                const workflows = new Set<string>(c.workflow ? [c.workflow.node] : []);
                let invoked = false;
                const seen = new Set<string>();
                for (let todo = def ? [def.id as string] : []; todo.length;) {
                    const d = todo.pop()!;
                    if (seen.has(d)) continue;
                    seen.add(d);
                    const callers = await db.query(
                        `MATCH (c:${NODE})-[:CALLS_ACTION|CALLS_WORKFLOW]->(d:${NODE} {id: $id}) RETURN c.id AS id`,
                        { id: d }
                    );
                    for (const x of callers) {
                        invoked = true;
                        const up = (await around(x.id as string)).find(
                            (r) => r.type === "Workflow" || r.type === "Action"
                        );
                        if (!up) continue;
                        if (up.type === "Workflow") workflows.add(up.id as string);
                        todo.push(up.id as string);
                    }
                }
                workflowsOf.set(anchor, [...workflows]);
                c.triggers = await triggersOf([...workflows]);
                if (invoked) c.entry = "any-caller";
                return c;
            })();
            contexts.set(anchor, p);
        }
        return p;
    };
    // Whether an action model applies by major tag or only possibly (REFERS_TO from the `uses:` reference).
    const majorLine = new Map<string, Promise<boolean>>();
    const isMajorLine = (model: string) => {
        if (!majorLine.has(model))
            majorLine.set(
                model,
                db
                    .query(`MATCH (:${NODE})-[r:REFERS_TO]->(m:${NODE} {id: $id}) RETURN r.props AS p`, { id: model })
                    .then((rows) =>
                        rows.some((r) => {
                            const p = r.p ? (JSON.parse(r.p as string) as Q) : {};
                            return p.match === "major" || p.certainty === "possible";
                        })
                    )
            );
        return majorLine.get(model)!;
    };

    const findings = new Map<string, EsqFinding>();
    const unknowns = new Map<string, EsqUnknown>();
    const errors: EsqResult["errors"] = [];
    const truncated = async (ruleId: string, node: string | null, detail: string, source?: string) => {
        const key = `${ruleId}|truncated|${node}|${detail}`;
        await fetch([node, source].filter((x): x is string => !!x));
        if (!unknowns.has(key))
            unknowns.set(key, {
                ruleId,
                reason: "truncated",
                ...(source && { source: loc(source) }),
                ...(node && { end: loc(node) }),
                boundary: { kind: "bound", detail },
            });
    };

    type Candidate = {
        rule: Detection;
        sink: Row;
        source?: string;
        path?: FlowPath;
        ids: string[]; // $path
        uncertainty: EsqFinding["uncertainty"];
        suppression?: EsqFinding["suppression"];
    };
    /** The exclusion that drops a candidate, if any: `final` when it does not read `$path` (it holds whatever the
     * witness), `path` when it does (another witness path may pass it). With `pathOnly`, only the latter run. */
    const excluded = async (c: Candidate, pathOnly = false): Promise<"final" | "path" | null> => {
        const params: Q = { sink: c.sink.id, source: c.source, path: c.ids };
        const xs = c.rule.exclusions ?? [];
        const reads = (q: string) => cypherParams(q).includes("path");
        if (!pathOnly) for (const q of xs) if (!reads(q) && (await run(q, params)).length) return "final";
        for (const q of xs) if (reads(q) && (await run(q, params)).length) return "path";
        return null;
    };
    /** Interceptors, then the finding (deduplicated). False when the rule's finding bound is reached. */
    const emit = async (c: Candidate, count: { n: number }): Promise<boolean> => {
        const r = c.rule;
        const params: Q = { sink: c.sink.id, source: c.source, path: c.ids };
        const rows: Q[] = [];
        for (const q of r.interceptors ?? []) rows.push(...(await run(q, params)));
        const sinkContext = c.path?.nodes.at(-1)?.context ?? [];
        const anchor = sinkContext[0] ?? c.sink.id;
        const ctx = await contextOf(anchor);
        for (const w of workflowsOf.get(anchor)!) rows.push(...(settingNotes.get(w) ?? []));
        const max = r.bounds?.maxFindings ?? DEFAULTS.maxFindings;
        if (count.n >= max) {
            await truncated(r.id, null, `finding bound ${max} reached`);
            return false;
        }
        count.n++;
        const t = performance.now();
        await fetch([
            ...c.ids,
            ...(c.sink.anchor ? [c.sink.anchor] : []),
            ...rows.map((x) => String(x.id)),
            ...(c.path?.nodes.flatMap((n) => n.context) ?? []),
        ]);
        const annotations = new Map<string, EsqAnnotation>();
        for (const x of rows) {
            if (x.id == null || x.kind == null || x.text == null)
                throw new Error("an interceptor query must RETURN id, kind and text");
            const a: EsqAnnotation = { kind: String(x.kind), text: String(x.text), location: loc(String(x.id)) };
            if (x.barrier != null) a.barrier = String(x.barrier);
            const key = `${a.location.node}\0${a.kind}\0${a.text}`;
            if (!annotations.get(key)?.barrier) annotations.set(key, a); // a row with a barrier wins over the same without
        }
        const notes = [...annotations.values()].sort(
            (a, b) =>
                cmp(a.location.file ?? "", b.location.file ?? "") ||
                (a.location.startLine ?? 0) - (b.location.startLine ?? 0) ||
                (a.location.startCol ?? 0) - (b.location.startCol ?? 0) ||
                cmp(a.kind + a.text, b.kind + b.text)
        );
        const uncertainty = [...c.uncertainty];
        const barrier = notes.find((a) => a.barrier);
        const suppression = c.suppression ?? (barrier && { by: "interceptor" as const, reason: barrier.barrier! });
        for (const a of notes)
            if (!a.barrier && a.kind === "guard")
                uncertainty.push({ kind: "guard", detail: `${a.kind}: ${a.text}`, node: a.location.node });
        const location = loc(c.sink.anchor ?? c.sink.id);
        const source = c.source === undefined ? undefined : loc(c.source);
        if (ctx.entry === "any-caller")
            uncertainty.push({
                kind: "any-caller",
                detail: `triggers of every local caller: ${ctx.triggers.join(", ")}`,
            });
        const fg = target.flow;
        const related: EsqFinding["related"] = [];
        if (source) related.push({ ...source, role: "source" });
        if (c.path) for (const n of c.path.nodes.slice(1, -1)) related.push({ ...loc(n.id), role: "step" });
        else for (const id of c.ids.slice(1)) related.push({ ...loc(id), role: "evidence" });
        if (c.sink.anchor && c.sink.anchor !== c.sink.id) related.push({ ...loc(c.sink.id), role: "step" });
        for (const a of notes) related.push({ ...a.location, role: "annotation" });
        const models: EsqModel[] = [];
        if (c.path && fg)
            for (const m of [...new Set(c.path.edges.map((e) => e.model as string | undefined))].filter(Boolean)) {
                const am = fg.nodes.get(m!);
                models.push({
                    id: m!,
                    action: String(am?.props.action ?? ""),
                    version: String(am?.props.version ?? ""),
                    provenance: String(am?.props.provenance ?? ""),
                });
            }
        models.sort((a, b) => cmp(a.id, b.id));
        const { confidence: conf, status } = confidence(uncertainty);
        const locKey = location.file
            ? `${location.file}:${location.startLine}:${location.startCol}-${location.endLine}:${location.endCol}`
            : location.node;
        const dedupKey = `${r.id}|${locKey}|${c.source ?? ""}`;
        const finding: EsqFinding = {
            id: sha(dedupKey),
            ruleId: r.id,
            ruleKind: r.kind,
            severity: r.severity,
            confidence: conf,
            status,
            message: r.message,
            location,
            ...(source && { source }),
            related,
            context: { ...ctx, callString: sinkContext },
            evidence: {
                ...(c.sink.kind !== undefined && { kind: c.sink.kind }),
                certainty: c.path?.certainty ?? c.sink.certainty ?? "definite",
                ...(c.path && {
                    path: {
                        nodes: c.path.nodes.map((n) => ({ ...loc(n.id), context: n.context })),
                        edges: c.path.edges.map(pathEdge),
                    },
                }),
                ...(c.path && fg && { landing: fg.boundary(c.sink.id, "forward") }),
                ...(!c.path && c.ids.length > 1 && { nodes: c.ids.slice(1).map(loc) }),
                ...(c.path && {
                    resources: c.path.nodes
                        .filter((n) => n.type === "ResourceVersion")
                        .map((n) => {
                            const p = props(n.id);
                            const res = typeof p.resource === "string" ? p.resource : null;
                            return {
                                node: n.id,
                                resource: res,
                                kind: res && fg ? str(fg.nodes.get(res)?.props.kind) : null,
                                name: n.name,
                                certainty: String(p.certainty ?? "definite"),
                            };
                        }),
                }),
            },
            provenance: { kind: models.length ? "summary" : "native", models },
            uncertainty,
            annotations: notes,
            explanation: r.invariant,
            remediation: r.remediation,
            ...(suppression && { suppression }),
            dedupKey,
        };
        const old = findings.get(dedupKey);
        if (!old || better(finding, old)) {
            findings.set(dedupKey, finding);
            reached.set(dedupKey, workflowsOf.get(anchor)!);
        }
        normalizing += performance.now() - t;
        return true;
    };

    const graphRule = async (r: EsqGraphRule, flagged?: string[]) => {
        const count = { n: 0 };
        for (const row of (await union(list(r.match), flagged)).values()) {
            const uncertainty: EsqFinding["uncertainty"] = [];
            if (row.certainty && row.certainty !== "definite")
                uncertainty.push({ kind: row.certainty, detail: `the rule's query reports ${row.certainty}` });
            const c: Candidate = { rule: r, sink: row, ids: [row.id, ...(row.evidence ?? [])], uncertainty };
            if (await excluded(c)) continue;
            if (!(await emit(c, count))) return;
        }
    };

    const flowRule = async (r: EsqFlowRule, flagged?: string[]) => {
        const fg = (target.flow ??= await FlowGraph.fromDb(target.db));
        const sources = await union(list(r.sources), flagged);
        const sinks = await union(list(r.sinks), flagged);
        const barriers = new Map<string, string>();
        for (const b of r.barriers ?? [])
            for (const row of await evaluate(b, flagged)) if (!barriers.has(row.id)) barriers.set(row.id, b.reason);
        if (!sources.size || (!sinks.size && !r.unknowns?.length)) return;
        const b = { ...DEFAULTS, ...r.bounds };
        const accept = r.accept ?? "possible";
        let states = 0;
        const count = { n: 0 };
        const to = [...sinks.keys()];
        const trace = (
            from: string,
            extra: { to?: string[]; avoid?: string[]; maxCertainty: Certainty; witnesses?: boolean }
        ) => {
            const res = fg.trace({
                from: [from],
                maxDepth: b.maxDepth,
                maxCallDepth: b.maxCallDepth,
                maxPaths: Infinity,
                summaries: r.summaries,
                maxStates: Math.max(1, b.maxStates - states),
                ...extra,
            });
            states += res.states;
            return res;
        };
        for (const s of sources.keys()) {
            if (states >= b.maxStates) {
                await truncated(
                    r.id,
                    null,
                    `state budget ${b.maxStates} reached; sources from ${s} on not searched`,
                    s
                );
                break;
            }
            const avoid = [...barriers.keys()];
            const incomplete = new Map<string, string>(); // node -> first bound or refusal hit there
            const note = (res: ReturnType<typeof trace>) => {
                for (const x of res.incomplete) if (!incomplete.has(x.node)) incomplete.set(x.node, x.reason);
            };
            // Best path per sink: the accepted certainty first, then stricter levels while a weaker path could improve.
            // A source that is itself a sink is a finding with a 0-edge path.
            const best = new Map<string, FlowPath>();
            if (sinks.has(s)) {
                const n = fg.nodes.get(s)!;
                best.set(s, {
                    nodes: [{ id: s, type: n.type, name: n.name, file: n.file, line: n.line, col: n.col, context: [] }],
                    edges: [],
                    hops: 0,
                    certainty: "definite",
                    contextDependent: false,
                    end: fg.boundary(s, "forward"),
                });
            }
            if (to.length)
                for (const level of CERTAINTIES.slice(0, RANK[accept] + 1).reverse()) {
                    if (level !== accept && ![...best.values()].some((p) => RANK[p.certainty] > RANK[level])) continue;
                    const res = trace(s, { to, avoid, maxCertainty: level });
                    note(res);
                    for (const p of res.paths) {
                        const sink = p.nodes.at(-1)!.id;
                        const cur = best.get(sink);
                        if (
                            !cur ||
                            RANK[p.certainty] < RANK[cur.certainty] ||
                            (p.certainty === cur.certainty && p.hops < cur.hops)
                        )
                            best.set(sink, p);
                    }
                }
            // Flows that reach a sink only through a barrier: reported, suppressed with the barrier's reason.
            const barred = new Map<string, FlowPath>();
            if (avoid.length && to.length) {
                const res = trace(s, { to, maxCertainty: accept });
                note(res);
                for (const p of res.paths) if (!best.has(p.nodes.at(-1)!.id)) barred.set(p.nodes.at(-1)!.id, p);
            }
            if (r.unknowns?.length) {
                const res = trace(s, { avoid, maxCertainty: accept });
                note(res);
                for (const p of res.paths)
                    if ((r.unknowns as string[]).includes(p.end.kind)) {
                        const end = p.nodes.at(-1)!.id;
                        await fetch([s, end]);
                        const key = `${r.id}|opaque|${s}|${end}|${p.end.kind}`;
                        unknowns.set(key, {
                            ruleId: r.id,
                            reason: "opaque",
                            source: loc(s),
                            end: loc(end),
                            boundary: p.end,
                        });
                    }
            }
            const exhausted = states >= b.maxStates;
            for (const [node, reason] of incomplete) await truncated(r.id, node, reason, s);
            const candidate = async (sink: string, p: FlowPath): Promise<Candidate> => {
                const u = pathUncertainty(p, incomplete, exhausted);
                for (const m of new Set(p.edges.map((e) => e.model as string | undefined)))
                    if (m && (await isMajorLine(m)))
                        u.push({
                            kind: "major-line",
                            detail: `action summary ${m} applies by major tag or only possibly`,
                            node: m,
                        });
                const bar = barred.has(sink) ? p.nodes.find((n) => barriers.has(n.id)) : undefined;
                return {
                    rule: r,
                    sink: sinks.get(sink)!,
                    source: s,
                    path: p,
                    ids: p.nodes.map((n) => n.id),
                    uncertainty: u,
                    ...(bar && { suppression: { by: "barrier" as const, reason: barriers.get(bar.id)! } }),
                };
            };
            // Other paths from this source (searched once, when first needed), avoiding the barriers unless the sink
            // is reached only through one.
            const others = new Map<boolean, { list: NonNullable<TraceResult["witnesses"]>; cut: boolean }>();
            const witnesses = (sink: string) => {
                const through = barred.has(sink);
                if (!others.has(through)) {
                    const res = trace(s, { to, ...(!through && { avoid }), maxCertainty: accept, witnesses: true });
                    const cut = res.incomplete.some((x) => x.reason.startsWith("state budget"));
                    others.set(through, { list: res.witnesses!, cut });
                }
                const o = others.get(through)!;
                const w = o.list(sink, MAX_WITNESSES);
                return { paths: w.paths, complete: w.complete && !o.cut };
            };
            for (const [sink, p] of [...best, ...barred].sort((x, y) => cmp(x[0], y[0]))) {
                let c: Candidate | undefined = await candidate(sink, p);
                const why = await excluded(c);
                if (why === "path") {
                    // Judged on one witness path: the finding stays if another path passes every exclusion.
                    const first = c.ids.join(" ");
                    const { paths, complete } = witnesses(sink);
                    c = undefined;
                    for (const q of paths) {
                        if (q.nodes.map((n) => n.id).join(" ") === first) continue;
                        const alt = await candidate(sink, q);
                        if (!(await excluded(alt, true))) {
                            c = alt;
                            break;
                        }
                    }
                    if (!c && !complete)
                        await truncated(
                            r.id,
                            sink,
                            `witness bound ${MAX_WITNESSES} reached: an exclusion holds on every path tried`,
                            s
                        );
                } else if (why) c = undefined;
                if (c && !(await emit(c, count))) return;
            }
        }
    };

    // Rules in id order, each after the rules its `after` names (validated acyclic when the pack loads).
    const byId = new Map(rules.map((r) => [r.id, r]));
    const order: Detection[] = [];
    const placed = new Set<string>();
    const place = (r: Detection) => {
        if (placed.has(r.id)) return;
        placed.add(r.id);
        for (const a of r.after ?? []) if (byId.has(a)) place(byId.get(a)!);
        order.push(r);
    };
    [...rules].sort((a, b) => cmp(a.id, b.id)).forEach(place);
    for (const r of order)
        try {
            let flagged: string[] | undefined;
            if (r.after) {
                const missing = r.after.filter((a) => !byId.has(a) || errors.some((e) => e.ruleId === a));
                if (missing.length) throw new Error(`'after' rule(s) ${missing.join(", ")} did not run`);
                flagged = [
                    ...new Set(
                        [...findings.values()]
                            .filter((f) => r.after!.includes(f.ruleId) && !f.suppression)
                            .map((f) => f.location.node)
                    ),
                ].sort();
            }
            await (r.kind === "graph" ? graphRule(r, flagged) : flowRule(r, flagged));
        } catch (e) {
            errors.push({ ruleId: r.id, message: (e as Error).message });
        }
    // Rules that ran only because a selected rule chains after them are not reported.
    const report = new Set(o.report ?? rules.map((r) => r.id));

    const t = performance.now();
    const out: EsqResult = {
        tool: { name: "espyal", version: VERSION, queryApi: QUERY_API },
        pack: o.pack ?? { name: "(none)", version: "(none)" },
        graphSchema: Number(schema),
        rules: rules
            .filter((r) => report.has(r.id))
            .map(ruleMeta)
            .sort((a, b) => cmp(a.id, b.id)),
        findings: [...findings.values()].filter((f) => report.has(f.ruleId)).sort(byPlace),
        unknowns: [...unknowns.values()]
            .filter((u) => report.has(u.ruleId))
            .sort(
                (a, b) =>
                    cmp(a.ruleId, b.ruleId) ||
                    cmp(a.reason, b.reason) ||
                    cmp(a.end?.file ?? "\uffff", b.end?.file ?? "\uffff") ||
                    (a.end?.startLine ?? 0) - (b.end?.startLine ?? 0) ||
                    (a.end?.startCol ?? 0) - (b.end?.startCol ?? 0) ||
                    cmp(JSON.stringify(a), JSON.stringify(b))
            ),
        errors,
    };
    normalizing += performance.now() - t;
    const timings = { normalizationMs: normalizing, analysisMs: performance.now() - t0 - normalizing };
    if (o.timings) Object.assign(o.timings, timings);
    return { result: out, reached, timings };
}

/** The kept one of two findings with one dedup key: unsuppressed, then more confident, then the shorter path. */
function better(a: EsqFinding, b: EsqFinding): boolean {
    if (!a.suppression !== !b.suppression) return !a.suppression;
    const lv = { high: 0, medium: 1, low: 2 };
    if (lv[a.confidence] !== lv[b.confidence]) return lv[a.confidence] < lv[b.confidence];
    const hops = (f: EsqFinding) => f.evidence.path?.edges.length ?? 0;
    return hops(a) !== hops(b) ? hops(a) < hops(b) : cmp(JSON.stringify(a), JSON.stringify(b)) < 0;
}

/** The uncertainties a flow path carries: its certainty, summary edges, unknown callers, assumed checkouts, and a bound
 * hit on one of its nodes (or the rule's state budget exhausted while searching from its source). */
function pathUncertainty(p: FlowPath, incomplete: Map<string, string>, exhausted: boolean): EsqFinding["uncertainty"] {
    const u: EsqFinding["uncertainty"] = [];
    if (p.certainty !== "definite")
        u.push({ kind: p.certainty, detail: `the weakest edge on the path is ${p.certainty}` });
    const summary = [...new Set(p.edges.filter((e) => e.source === "summary").map((e) => String(e.model)))];
    if (summary.length) u.push({ kind: "summary", detail: `edges from action summaries: ${summary.join(", ")}` });
    const lost = p.edges.find((e) => e.unknownCaller);
    if (lost)
        u.push({
            kind: "unknown-caller",
            detail: "the path returns to a caller the traversal does not know",
            node: lost.to,
        });
    const ws = p.edges.find((e) => e.workspace === "assumed-checkout");
    if (ws)
        u.push({
            kind: "assumed-checkout",
            detail: "a repository file is assumed checked out as in the snapshot",
            node: ws.to,
        });
    // Not the end: a bound hit going on from the sink is beyond this path.
    for (const n of p.nodes.slice(0, -1))
        if (incomplete.has(n.id)) {
            u.push({ kind: "truncated", detail: incomplete.get(n.id)!, node: n.id });
            break;
        }
    if (exhausted)
        u.push({ kind: "truncated", detail: "the rule's state budget ran out while searching from this source" });
    return u;
}

function pathEdge(e: PathEdge): EsqPathEdge {
    const out: EsqPathEdge = {
        from: e.from,
        to: e.to,
        kind: str(e.kind),
        via: str(e.via),
        certainty: ((e.certainty as Certainty) ?? "definite") as Certainty,
    };
    if (e.call !== undefined) out.call = String(e.call);
    if (e.site !== undefined) out.site = String(e.site);
    if (e.source !== undefined) out.source = String(e.source);
    if (e.model !== undefined) out.model = String(e.model);
    if (Array.isArray(e.rule)) out.rule = e.rule.map(String);
    if (e.unknownCaller) out.unknownCaller = true;
    if (e.workspace !== undefined) out.workspace = String(e.workspace);
    return out;
}
