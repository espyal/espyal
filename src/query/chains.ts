// Chains: what the findings of one repository lead to. Capability rules say what an attacker holds after a finding,
// consequence rules where that arrives (their sinks). The rules decide each transition; this file joins them, keeps the
// evidence, and picks the best path for each pair of finding and sink. Findings are read here and never changed.
import { createHash } from "node:crypto";
import { NODE } from "../schema.js";
import {
    CHAIN_STATES,
    INTERACTIONS,
    type EsqCapability,
    type EsqCapabilityRule,
    type EsqChain,
    type EsqChainSink,
    type EsqChainStep,
    type EsqConsequenceRule,
    type EsqFinding,
    type EsqLocation,
    type EsqResult,
    type EsqRule,
    type EsqSelector,
    type EsqUnknown,
} from "./api.js";
import { cypherParams, list, queries } from "./validate.js";

type Q = Record<string, unknown>;
type Db = { query: (q: string, params?: Q) => Promise<Q[]> };
/** What is reached from a finding: the node, and the steps to it. */
type Reach = { finding: EsqFinding; node: string; steps: EsqChainStep[] };

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const MAX_CHAINS = 1_000;

export const isChainRule = (r: EsqRule): r is EsqCapabilityRule | EsqConsequenceRule =>
    r.kind === "capability" || r.kind === "consequence";

/** The weakest state and the most interaction on a path. */
export const stateOf = (steps: Pick<EsqChainStep, "state">[]) =>
    CHAIN_STATES[Math.max(0, ...steps.map((s) => CHAIN_STATES.indexOf(s.state)))];
export const interactionOf = (steps: Pick<EsqChainStep, "interaction">[]) =>
    INTERACTIONS[Math.max(0, ...steps.map((s) => INTERACTIONS.indexOf(s.interaction)))];

const order = (a: Reach, b: Reach) =>
    CHAIN_STATES.indexOf(stateOf(a.steps)) - CHAIN_STATES.indexOf(stateOf(b.steps)) ||
    INTERACTIONS.indexOf(interactionOf(a.steps)) - INTERACTIONS.indexOf(interactionOf(b.steps)) ||
    a.steps.length - b.steps.length ||
    cmp(JSON.stringify(a.steps), JSON.stringify(b.steps));

export async function resolveChains(
    db: Db,
    rules: EsqRule[],
    findings: EsqFinding[],
    failed: Set<string>
): Promise<{
    capabilities: EsqCapability[];
    sinks: EsqChainSink[];
    chains: EsqChain[];
    unknowns: EsqUnknown[];
    errors: EsqResult["errors"];
}> {
    const nodes = new Map<string, EsqLocation>();
    const fetch = async (ids: string[]) => {
        const missing = [...new Set(ids)].filter((id) => !nodes.has(id));
        if (!missing.length) return;
        const n = (x: unknown, add = 0) => (x === null || x === undefined ? null : Number(x) + add);
        const s = (x: unknown) => (x === null || x === undefined ? null : String(x));
        for (const r of await db.query(
            `MATCH (n:${NODE}) WHERE n.id IN $ids RETURN n.id AS id, n.type AS type, n.name AS name, n.file AS file, n.line AS line, n.col AS col, n.endLine AS endLine, n.endCol AS endCol`,
            { ids: missing }
        ))
            nodes.set(String(r.id), {
                node: String(r.id),
                type: String(r.type),
                name: s(r.name),
                file: s(r.file),
                startLine: n(r.line),
                startCol: n(r.col, 1),
                endLine: n(r.endLine),
                endCol: n(r.endCol, 1),
            });
    };
    const loc = (id: string) => {
        const l = nodes.get(id);
        if (!l) throw new Error(`no node ${id}`);
        return l;
    };
    const rowsOf = async (s: EsqSelector, params: Q): Promise<Q[]> => {
        const all = { ...params };
        for (const [k, u] of Object.entries(s.uses ?? {})) {
            const ids = [...new Set((await rowsOf(u, params)).map((r) => String(r.id)))].sort();
            if (!ids.length) return [];
            all[k] = ids;
        }
        const out: Q[] = [];
        for (const q of queries(s)) {
            const named = Object.fromEntries(cypherParams(q).map((p) => [p, all[p]]));
            out.push(...(await db.query(q, Object.keys(named).length ? named : undefined)));
        }
        return out;
    };

    const reached = new Map<string, Reach[]>(); // by rule
    for (const f of findings) {
        if (f.suppression) continue;
        const step: EsqChainStep = {
            ruleId: f.ruleId,
            location: f.location,
            state: f.blockedBy ? "blocked" : f.status === "possible" ? "unknown" : "confirmed",
            interaction: "none",
            text: f.blockedBy
                ? `${f.message}. Not reachable now: ${[...new Set(f.blockedBy.map((b) => b.detail))].join("; ")}`
                : f.message,
        };
        reached.set(f.ruleId, [...(reached.get(f.ruleId) ?? []), { finding: f, node: f.location.node, steps: [step] }]);
    }

    const errors: EsqResult["errors"] = [];
    const unknowns: EsqUnknown[] = [];
    const sinks: EsqChainSink[] = [];
    const chains: EsqChain[] = [];
    const byId = new Map(rules.map((r) => [r.id, r]));

    /** The best path to each node, per finding. */
    const follow = async (r: EsqCapabilityRule | EsqConsequenceRule, only?: Set<string>): Promise<Reach[]> => {
        const best = new Map<string, Reach>();
        for (const link of r.links) {
            const missing = link.after.filter((a) => !byId.has(a) || failed.has(a));
            if (missing.length) throw new Error(`'after' rule(s) ${missing.join(", ")} did not run`);
            const from = new Map<string, Reach[]>();
            for (const x of link.after.flatMap((a) => reached.get(a) ?? []))
                from.set(x.node, [...(from.get(x.node) ?? []), x]);
            if (!from.size) continue;
            const rows = await rowsOf(link, { flagged: [...from.keys()].sort() });
            await fetch(rows.flatMap((x) => [String(x.id), ...((x.evidence as string[] | null) ?? [])]));
            for (const x of rows) {
                const [id, start] = [String(x.id), String(x.from)];
                const state = String(x.state ?? "confirmed") as EsqChainStep["state"];
                const interaction = String(x.interaction ?? "none") as EsqChainStep["interaction"];
                if (!CHAIN_STATES.includes(state)) throw new Error(`a link returned the state '${state}'`);
                if (!INTERACTIONS.includes(interaction))
                    throw new Error(`a link returned the interaction '${interaction}'`);
                if (typeof x.text !== "string") throw new Error("a link must RETURN text");
                if (only && !only.has(id)) throw new Error("a link of a consequence must end at one of its sinks");
                const evidence = [...new Set((x.evidence as string[] | null) ?? [])].sort().map(loc);
                const step: EsqChainStep = {
                    ruleId: r.id,
                    location: loc(id),
                    state,
                    interaction,
                    text: x.text,
                    ...(evidence.length && { evidence }),
                };
                for (const f of from.get(start) ?? []) {
                    const next: Reach = { finding: f.finding, node: id, steps: [...f.steps, step] };
                    const key = `${f.finding.id}\0${id}`;
                    const old = best.get(key);
                    if (!old || order(next, old) < 0) best.set(key, next);
                }
            }
        }
        return [...best.values()].sort((a, b) => cmp(a.finding.id, b.finding.id) || cmp(a.node, b.node));
    };

    const placed = new Set<string>();
    const run = async (r: EsqRule | undefined) => {
        if (!r || !isChainRule(r) || placed.has(r.id)) return;
        placed.add(r.id);
        for (const a of r.links.flatMap((l) => l.after)) await run(byId.get(a));
        try {
            if (r.kind === "capability") return void reached.set(r.id, await follow(r));
            const rows = new Map<string, Q>();
            for (const s of list(r.sinks))
                for (const x of await rowsOf(s, {})) if (!rows.has(String(x.id))) rows.set(String(x.id), x);
            await fetch([...rows.values()].flatMap((x) => [String(x.id), String(x.job)]));
            const mine = new Map(
                [...rows].map(([id, x]): [string, EsqChainSink] => [
                    id,
                    { ruleId: r.id, target: r.target, location: loc(id), job: loc(String(x.job)) },
                ])
            );
            sinks.push(...mine.values());
            const paths = await follow(r, new Set(mine.keys()));
            for (const p of paths.slice(0, MAX_CHAINS)) {
                const s = mine.get(p.node)!;
                const l = s.location;
                chains.push({
                    id: createHash("sha256")
                        .update(`${r.id}|${p.finding.dedupKey}|${l.file}:${l.startLine}:${l.startCol}`)
                        .digest("hex")
                        .slice(0, 16),
                    ruleId: r.id,
                    target: r.target,
                    severity: r.severity,
                    message: r.message,
                    findingId: p.finding.id,
                    state: stateOf(p.steps),
                    interaction: interactionOf(p.steps),
                    sink: s,
                    steps: p.steps,
                });
            }
            if (paths.length > MAX_CHAINS)
                unknowns.push({
                    ruleId: r.id,
                    reason: "truncated",
                    boundary: { kind: "bound", detail: `chain bound ${MAX_CHAINS} of ${paths.length} reached` },
                });
        } catch (e) {
            failed.add(r.id);
            errors.push({ ruleId: r.id, message: (e as Error).message });
        }
    };
    for (const r of [...rules].sort((a, b) => cmp(a.id, b.id))) await run(r);

    const place = (a: { ruleId: string; location: EsqLocation }, b: { ruleId: string; location: EsqLocation }) =>
        cmp(a.ruleId, b.ruleId) ||
        cmp(a.location.file ?? "", b.location.file ?? "") ||
        (a.location.startLine ?? 0) - (b.location.startLine ?? 0) ||
        cmp(a.location.node, b.location.node);
    return {
        capabilities: rules
            .filter((r) => r.kind === "capability")
            .flatMap((r) =>
                (reached.get(r.id) ?? []).map((x) => ({
                    ruleId: r.id,
                    findingId: x.finding.id,
                    location: x.steps.at(-1)!.location,
                    state: stateOf(x.steps),
                    interaction: interactionOf(x.steps),
                    steps: x.steps,
                }))
            )
            .sort((a, b) => place(a, b) || cmp(a.findingId, b.findingId)),
        sinks: sinks.sort(place),
        chains: chains.sort(
            (a, b) =>
                CHAIN_STATES.indexOf(a.state) - CHAIN_STATES.indexOf(b.state) ||
                INTERACTIONS.indexOf(a.interaction) - INTERACTIONS.indexOf(b.interaction) ||
                place(
                    { ruleId: a.ruleId, location: a.sink.location },
                    { ruleId: b.ruleId, location: b.sink.location }
                ) ||
                cmp(a.id, b.id)
        ),
        unknowns,
        errors,
    };
}
