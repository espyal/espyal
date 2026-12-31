// The runner layer (Phase 5): what GitHub's runner does with the files and environment programs use, from the
// operations and reads the frontends report (interface.ts). Runner-managed state becomes RunnerResource nodes (layer
// "state"), each state after a write a ResourceVersion: DECLARES (resource -> version), PRECEDES (version order), WRITES
// (operation -> version), READS (reader -> version), and FLOWS_TO from the written values (via RECORD) and to the reads
// that see the version (via STATE). Step outputs go into the step's CallOutput {provider: "command"}. Every rule cites
// the research notes (phase5-runner-semantics.md, question Qn) at actions/runner b48fb9722f7a73c5ccdc6701d795c34c4158d81f
// and says whether the docs state it (documented) or only the runner code shows it (implementation).
// Nothing here knows a frontend language: it reads the GitHub Actions graph and the interface data.
import { posix } from "node:path";
import { jsEffect, mayWrite } from "../../actions/effects.js";
import { MODELS } from "../../actions/registry.js";
import type { ResourceModel } from "../../actions/types.js";
import type { Graph, Loc } from "../../graph.js";
import { nodeId, type EdgeRow, type Rel } from "../../schema.js";
import { YamlView } from "../../yaml/view.js";
import type { FlowKind } from "../dataflow.js";
import type { EnvRead, PathRef, ResourceOperation, Segment } from "./interface.js";

const LANGUAGE = "github-actions";
const NV1 = "a major tag of a model verified at one commit only: the tag may name another commit (NV1)";
/** A piece of written text tagged with the operation (index into the step's list for its file) that wrote it. */
type Tagged = Segment & { op?: number };
type Value = { value: string; kind?: FlowKind; op?: number; delimited?: true };
/** One record of an env-file (GITHUB_ENV / GITHUB_OUTPUT / GITHUB_STATE), a GITHUB_PATH line, or a summary. */
type Rec = {
    name: string | null; // null: a record whose name is not known (any text a dynamic segment brings)
    value: Tagged[];
    format?: "line" | "heredoc";
    delimiter?: string;
    known: boolean; // its extent and name are static
    possible?: true; // it exists only if a dynamic value has the right text (dynamic delimiter)
    later?: true; // dynamic text follows it in the file: a record of the same name may come after it
    ops: number[]; // the operations whose text makes it up, in order
};
type StepInfo = {
    id: string;
    index: number;
    owner: string;
    cond: boolean;
    always: boolean; // its `if:` may run it after an earlier step failed or was skipped (Q10)
    sid: string | null;
    env: Set<string>;
};
/** A version visible to later steps of its owner (Job or Action), from step `index` on (exclusive). */
type Entry = { name: string; version: string; index: number; kills: boolean; certainty: string };
type Line = { segs: Tagged[]; ops: number[] };
/** A checkout's version of the workspace tree under its destination (Phase 7, actions/checkout). */
type Checkout = {
    job: string;
    index: number; // its job step
    dest: string | null; // workspace-relative destination (null: not static)
    v: string;
    model: string;
    rule: string[];
    snapshot: "assumed" | "not-assumed";
    ref: string | null;
    repository: string | null;
};

/** Lines of written text: static newlines split; a dynamic segment stays inside its line. Each line lists the
 * operations that wrote into it or ended it. */
function lines(segs: Tagged[]): Line[] {
    const out: Line[] = [{ segs: [], ops: [] }];
    const mark = (l: Line, op?: number) => {
        if (op !== undefined && !l.ops.includes(op)) l.ops.push(op);
    };
    for (const s of segs) {
        if (!("text" in s)) {
            out.at(-1)!.segs.push(s);
            mark(out.at(-1)!, s.op);
            continue;
        }
        const parts = s.text.split("\n");
        parts.forEach((t, i) => {
            if (i) out.push({ segs: [], ops: [] });
            const l = out.at(-1)!;
            if (t || i < parts.length - 1) mark(l, s.op);
            const last = l.segs.at(-1);
            if (t && last && "text" in last) l.segs[l.segs.length - 1] = { text: last.text + t };
            else if (t) l.segs.push({ text: t });
        });
    }
    return out;
}
const isStatic = (l: Segment[]) => l.every((s) => "text" in s);
const textOf = (l: Segment[]) => l.map((s) => ("text" in s ? s.text : "")).join("");
const sameValue = (a: Tagged, b: Tagged) => !("text" in a) && !("text" in b) && a.value === b.value;
const valuesOf = (segs: Tagged[]) => segs.filter((s): s is Value => !("text" in s));
/** One record without a name per operation that writes dynamic text: it may contain records of any name. A value
 * inside a heredoc it cannot close (`delimited`: @actions/core's random delimiter, J4) starts none. */
const unnamedOf = (segs: Tagged[]): Rec[] => {
    const open = valuesOf(segs).filter((s) => !s.delimited);
    return [...new Set(open.map((s) => s.op))].map((op) => ({
        name: null,
        value: open.filter((s) => s.op === op),
        known: false,
        ops: op === undefined ? [] : [op],
    }));
};

/**
 * Records of an env file (Q1, implementation: FileCommandManager.cs EnvFileKeyValuePairs 353-496). Whichever of `=` and
 * `<<` comes first in the line decides the form; nothing is trimmed; empty lines are skipped. `NAME<<DELIM`: the value
 * is the lines up to one equal to DELIM; with a dynamic delimiter, up to a later line that repeats it (the same values),
 * else up to the next static line (which may close it).
 * Any dynamic segment may contain newlines, so it may start records of its own: one record without a name carries them.
 * `content`: the whole text the step wrote to the file (Q1: the runner parses the file once, after the step).
 */
export function records(content: Tagged[]): Rec[] {
    const out: Rec[] = [];
    const ls = lines(content);
    const ends: number[] = []; // the last line of each record
    const join = (part: Line[]) => part.flatMap((l, i) => (i ? [{ text: "\n" }, ...l.segs] : l.segs));
    const opsOf = (part: Line[]) => [...new Set(part.flatMap((l) => l.ops))].sort((a, b) => a - b);
    for (let i = 0; i < ls.length; i++) {
        const l = ls[i].segs;
        if (!l.length) continue;
        const head = "text" in l[0] ? l[0].text : "";
        const eq = head.indexOf("=");
        const hd = head.indexOf("<<");
        if (eq > 0 && (hd < 0 || eq < hd)) {
            const rest = head.slice(eq + 1);
            out.push({
                name: head.slice(0, eq),
                value: [...(rest ? [{ text: rest }] : []), ...l.slice(1)],
                format: "line",
                known: true,
                ops: opsOf([ls[i]]),
            });
            ends.push(i);
        } else if (hd > 0 && (eq < 0 || hd < eq)) {
            const name = head.slice(0, hd);
            const delimiter = isStatic(l) ? head.slice(hd + 2) : null;
            if (delimiter === "") continue; // rejected by the runner ("<<" with nothing after it)
            // A dynamic delimiter that a later line repeats exactly (the same values: one variable read twice by the
            // same write) closes there, whatever its run-time text; otherwise the next static line may close it.
            const rest = [...(head.slice(hd + 2) ? [{ text: head.slice(hd + 2) }] : []), ...l.slice(1)];
            const repeated = (x: Tagged[]) =>
                x.length === rest.length &&
                x.every((y, k) =>
                    "text" in y ? y.text === (rest[k] as { text?: string }).text : sameValue(y, rest[k])
                );
            const again = delimiter === null ? ls.findIndex((x, k) => k > i && repeated(x.segs)) : -1;
            let j = i + 1;
            while (
                j < ls.length &&
                !(again < 0
                    ? isStatic(ls[j].segs) &&
                      (delimiter === null ? ls[j].segs.length > 0 : textOf(ls[j].segs) === delimiter)
                    : j === again)
            )
                j++;
            const found = j < ls.length;
            out.push({
                name,
                value: join(ls.slice(i + 1, j)),
                format: "heredoc",
                delimiter: delimiter ?? undefined,
                known: (delimiter !== null || again >= 0) && found,
                // A dynamic delimiter no repeat closes, or a static one no static line closes: only dynamic text may
                // end it (else the runner fails the step, Q1 "Matching delimiter not found").
                possible: (delimiter === null && again < 0) || !found ? true : undefined,
                ops: opsOf(ls.slice(i, j + 1)),
            });
            ends.push(j);
            i = j;
        }
        // A static line with neither form fails the step (Q1 "Invalid format"); a dynamic one is in the records below.
    }
    out.forEach((r, k) => {
        // (A value inside a heredoc it cannot close, `delimited`, brings no record of its own.)
        if (ls.slice(ends[k] + 1).some((l) => l.segs.some((x) => !("text" in x) && !x.delimited))) r.later = true;
    });
    return [...out, ...unnamedOf(content)];
}

/** `paths`: every file of the repository snapshot (an initial workspace file links to its File). */
export function runnerState(g: Graph, ops: ResourceOperation[], reads: EnvRead[], paths: Set<string> = new Set()) {
    const v = new YamlView(g);
    const into = new Map<string, EdgeRow[]>();
    for (const e of g.edges) {
        const k = `${e.rel}\0${e.to}`;
        const a = into.get(k);
        if (a) a.push(e);
        else into.set(k, [e]);
    }
    const incoming = (id: string, rel: Rel) => into.get(`${rel}\0${id}`) ?? [];
    const loc = (id: string): Loc => {
        const n = g.node(id);
        return {
            startOffset: n.startOffset,
            endOffset: n.endOffset,
            line: n.line,
            col: n.col,
            endLine: n.endLine,
            endCol: n.endCol,
        };
    };
    const setProps = (id: string, p: Record<string, unknown>) =>
        (g.nodes.get(id)!.props = JSON.stringify({ ...g.props(id), ...p }));
    const weaken = (e: EdgeRow) =>
        (e.props = JSON.stringify({ ...JSON.parse(e.props ?? "{}"), certainty: "possible" }));

    /** True for a Job with `strategy.matrix` (else undefined: no prop). */
    const matrixJob = (scope: string) => {
        if (g.node(scope).type !== "Job") return undefined;
        const pair = g.out(scope, "DERIVED_FROM")[0]?.to;
        const job = pair ? v.deref(g.out(pair, "HAS_VALUE")[0]?.to ?? null) : null;
        return v.get(v.get(job, "strategy")?.value ?? null, "matrix") ? true : undefined;
    };
    // Steps of every job and composite action, in order.
    const steps = new Map<string, StepInfo>();
    const owned = new Map<string, StepInfo[]>();
    for (const n of g.nodes.values()) {
        if ((n.type !== "Job" && n.type !== "Action") || n.language !== LANGUAGE) continue;
        const list = g.out(n.id, "HAS_STEP").map((e) => {
            const yaml = g.out(e.to, "DERIVED_FROM")[0].to;
            const coe = v.get(yaml, "continue-on-error")?.value ?? null;
            const cond = v.get(yaml, "if")?.value ?? null;
            const s: StepInfo = {
                id: e.to,
                index: e.idx!,
                owner: n.id,
                // Q10 (documented): `if:` may skip the step; continue-on-error lets later steps run after it failed
                // part-way (its file commands are still processed: ActionRunner.cs 276-283, implementation).
                cond: g.out(e.to, "HAS_CONDITION").length > 0 || (coe !== null && v.str(coe) !== "false"),
                // Q10 (documented, EXPR "Status check functions"): with always() / failure() / cancelled() in `if:` the
                // step may run after an earlier step failed or was skipped (so that step's writes may be missing).
                always: cond !== null && /\b(always|failure|cancelled)\s*\(/.test(v.str(cond) ?? ""),
                sid: (g.props(e.to).id as string | undefined) ?? null,
                env: new Set(
                    g
                        .out(e.to, "DECLARES")
                        .filter((d) => g.node(d.to).type === "EnvVar")
                        .map((d) => d.key!)
                ),
            };
            steps.set(s.id, s);
            return s;
        });
        owned.set(n.id, list);
    }
    // Local composite actions and the steps that call them.
    const callers = new Map<string, StepInfo[]>();
    const calls = new Map<string, string>(); // calling step -> local composite action
    for (const e of g.edges)
        if (e.rel === "CALLS_ACTION" && steps.has(e.from) && owned.get(e.to)?.length) {
            callers.set(e.to, [...(callers.get(e.to) ?? []), steps.get(e.from)!]);
            calls.set(e.from, e.to);
        }

    // ---- resources and versions ----
    const resources = new Map<string, string[]>(); // resource -> its versions in order
    /** `key`: what identifies a symbolic resource (no name): its operation and invocation chain. */
    const resource = (
        kind: string,
        scope: string,
        name: string | null,
        key: string,
        more: Record<string, unknown> & { base?: string } = {}
    ) => {
        const id = nodeId("RunnerResource", LANGUAGE, kind, scope, more.base ?? "", name ?? key);
        if (!g.nodes.has(id)) {
            g.addNode({
                id,
                layer: "state",
                language: LANGUAGE,
                type: "RunnerResource",
                file: null,
                name,
                // Q11: one Job scope stands for every leg of a matrix job (legs never share state): `matrix` says the
                // scope is that abstraction, not one run.
                props: { kind, scope, symbolic: name === null || undefined, ...more, matrix: matrixJob(scope) },
            });
            resources.set(id, []);
        }
        return id;
    };
    const flowed = new Set<string>();
    const flow = (from: string, to: string, props: Record<string, unknown>) => {
        const k = `${from}\0${to}\0${JSON.stringify(props)}`;
        if (flowed.has(k)) return;
        flowed.add(k);
        g.addEdge("FLOWS_TO", from, to, { props });
    };
    /** The commands that started an operation's program, outermost first (with the composite action's calling step). */
    const chainOf = (op: ResourceOperation, outer?: string) => [
        ...(outer ? [outer] : []),
        ...(op.sites ?? (op.site ? [op.site] : [])),
    ];
    /** Call / return props for an edge crossing these invocations at once (flow.ts pushes or pops them together). */
    const tag = (call: "enter" | "exit", chain: string[]) =>
        chain.length ? { call, site: chain.at(-1), sites: chain.length > 1 ? chain : undefined } : {};
    /** The record's value flows into `to` (RECORD); from code run at another site, only on return to that site. */
    const record = (r: Rec, list: ResourceOperation[], to: string, file: string, certainty: string) => {
        const vals = valuesOf(r.value);
        const single = vals.length === 1 && r.value.length === 1;
        for (const s of vals)
            flow(s.value, to, {
                kind: single ? (s.kind ?? "value") : "interpolate",
                certainty: r.possible || r.name === null ? "possible" : certainty,
                via: "RECORD",
                channel: file,
                ...tag("exit", chainOf(list[s.op!])),
            });
        for (const k of r.ops)
            g.addEdge("WRITES", list[k].node, to, {
                key: r.name ?? undefined,
                props: { kind: list[k].kind, channel: file },
            });
    };
    const version = (
        res: string,
        op: ResourceOperation,
        key: string,
        r: { name: string | null; known: boolean; format?: string; delimiter?: string },
        props: Record<string, unknown>,
        chain = chainOf(op)
    ) => {
        const n = g.node(op.node);
        const id = g.addNode({
            id: nodeId("ResourceVersion", LANGUAGE, res, op.node, op.context.step, chain.join(","), op.order, key),
            layer: "state",
            language: LANGUAGE,
            type: "ResourceVersion",
            file: n.file,
            loc: loc(op.node),
            name: r.name,
            props: {
                resource: res,
                after: op.context.step,
                operation: op.node,
                order: op.order,
                content: r.known ? "known" : "unknown",
                format: r.format,
                delimiter: r.delimiter,
                ...props,
            },
        });
        g.addEdge("DECLARES", res, id, { key: r.name ?? undefined });
        resources.get(res)!.push(id);
        return id;
    };

    const timelines = new Map<string, Entry[]>(); // Job / Action -> env entries in step order
    const unnamed = new Map<string, StepInfo[]>(); // Job / Action -> steps writing GITHUB_ENV records of unknown name
    const outputs = new Map<string, { co: Set<string>; unknown: boolean }>(); // step -> written outputs
    const runner = ops.filter((o) => o.path.base === "runner-file" && o.kind !== "read" && steps.has(o.context.step));
    const pos = (o: ResourceOperation) => steps.get(o.context.step)!;
    runner.sort(
        (a, b) =>
            cmp(pos(a).owner, pos(b).owner) || pos(a).index - pos(b).index || a.order - b.order || cmp(a.node, b.node)
    );
    // A JavaScript action's post entry runs at job end (J1): its records are another parse, never the step's.
    const byStep = new Map<string, ResourceOperation[]>();
    const group = (o: ResourceOperation) => `${o.context.step}${o.context.stage === "post" ? "\0post" : ""}`;
    for (const o of runner) byStep.set(group(o), [...(byStep.get(group(o)) ?? []), o]);
    /** The records of the text operations `ks` of `list` wrote, in order. Q6 (implementation: AddPathFileCommand,
     * FileCommandManager.cs 127-158): GITHUB_PATH has one directory per line, no records; Q7 (documented): the summary
     * is free Markdown (one version per operation). */
    const parse = (file: string, list: ResourceOperation[], ks: number[]): Rec[] => {
        const segs = ks.flatMap((k) =>
            (list[k].content ?? [{ value: list[k].value ?? list[k].node }]).map((x): Tagged => ({ ...x, op: k }))
        );
        if (file === "GITHUB_PATH")
            return [
                ...lines(segs)
                    .filter((l) => l.segs.length && isStatic(l.segs))
                    .map((l): Rec => ({ name: textOf(l.segs), value: [], format: "line", known: true, ops: l.ops })),
                ...unnamedOf(segs),
            ];
        if (file === "GITHUB_STEP_SUMMARY")
            return ks.map((k) => {
                const value = valuesOf(segs.filter((x) => x.op === k));
                return { name: file, value, known: !value.length, ops: [k] };
            });
        return ["GITHUB_ENV", "GITHUB_OUTPUT", "GITHUB_STATE"].includes(file) ? records(segs) : [];
    };
    const TRUNCATED = "discarded: a later truncating write (>) in the step replaced the file";
    const POST = "written by the action's post entry, which runs at job end (J1): no later step sees it";
    for (const all of byStep.values()) {
        const stepId = all[0].context.step;
        const st = steps.get(stepId)!;
        const post = all[0].context.stage === "post";
        for (const file of [...new Set(all.map((o) => o.path.text!))]) {
            const list = all.filter((o) => o.path.text === file);
            // Q1/Q2 (implementation: ProcessFiles runs after the step, ActionRunner.cs 276-283, and reads the whole
            // file): the texts of the step's operations on the file, in execution order, are parsed as one text, so a
            // line or heredoc one write leaves open continues in the next (`echo -n`, a heredoc written by three
            // `echo`s). An unconditional truncating write (`>`) discards everything written before it; a conditional
            // one may (the earlier records become possible).
            const cuts = [0, ...list.flatMap((o, k) => (k && o.kind === "write" && !o.conditional ? [k] : []))];
            const found = cuts.flatMap((from, j) => {
                const to = cuts[j + 1] ?? list.length;
                const ks = list.slice(from, to).map((_, i) => from + i);
                // Per operation, in order (a stable sort keeps the text order of records).
                return parse(file, list, ks)
                    .sort((a, b) => Math.min(...a.ops) - Math.min(...b.ops))
                    .map((r) => ({ r, dead: to < list.length }));
            });
            const last = (r: Rec) => Math.max(-1, ...r.ops);
            const erased = (r: Rec) => list.some((o, k) => k > last(r) && o.kind === "write" && o.conditional);
            // Q1/Q5 (implementation: records applied in order, StepsContext.SetOutput / Global.EnvironmentVariables
            // overwrite): within a step the last record of a name wins; an unconditional, well-formed later record
            // hides the earlier ones; several that may each be last are all possible.
            const kills = (r: Rec) =>
                r.known && !r.possible && r.name !== null && r.ops.every((k) => !list[k].conditional);
            const alive = found.map(
                (x, k) =>
                    !x.dead &&
                    (x.r.name === null ||
                        !found.slice(k + 1).some((y) => !y.dead && y.r.name === x.r.name && kills(y.r)))
            );
            for (const [i, { r, dead }] of found.entries()) {
                const op = list[r.ops[0] ?? 0];
                const count = found.filter((y, k) => alive[k] && y.r.name === r.name).length;
                // Q2/Q10: processed after the step, also when it fails; an `if:` / continue-on-error step:
                // conditional. Dynamic text after the record may hold another record of its name (`later`).
                const certainty =
                    r.possible ||
                    r.later ||
                    r.name === null ||
                    !alive[i] ||
                    count > 1 ||
                    erased(r) ||
                    r.ops.some((k) => list[k].conditional)
                        ? "possible"
                        : st.cond
                          ? "conditional"
                          : "definite";
                const gone = dead ? { dropped: true, reason: TRUNCATED } : {};
                const scope = op.context.job ?? op.context.action!;
                const key = `${op.node}\0${chainOf(op).join(",")}`;
                if (file === "GITHUB_OUTPUT") {
                    const out = outputs.get(stepId) ?? { co: new Set<string>(), unknown: false };
                    outputs.set(stepId, out);
                    if (r.name !== null && st.sid !== null && !post) {
                        // Q5 (documented): the output of a step with an id, `steps.<id>.outputs.<name>`: the last
                        // record of the name (a record overwritten or discarded by `>` never becomes the output).
                        if (alive[i]) {
                            const co = commandOutput(st, r.name);
                            out.co.add(co);
                            record(r, list, co, file, certainty);
                        }
                        continue;
                    }
                    out.unknown ||= r.name === null && !dead && !post;
                    // Q5 (implementation: ExecutionContext.cs 711-725): a step without an id has no outputs.
                    const res = resource("output", stepId, r.name, key);
                    const id = version(res, op, `${i}`, r, {
                        certainty,
                        dropped: r.name !== null || undefined,
                        reason: post ? POST : r.name !== null ? "step has no id: its outputs are dropped" : undefined,
                        ...gone,
                    });
                    record(r, list, id, file, certainty);
                    continue;
                }
                const kind =
                    { GITHUB_ENV: "env", GITHUB_PATH: "path", GITHUB_STEP_SUMMARY: "summary" }[file] ?? "state";
                // env / path: the job's (or, inside a composite action, the action's) state; summary / state: the step's.
                const res = resource(kind, kind === "env" || kind === "path" ? scope : stepId, r.name, key);
                // Q1 (documented): GITHUB_ENV cannot set NODE_OPTIONS (implementation: case-insensitive block list).
                const blocked = kind === "env" && r.name?.toUpperCase() === "NODE_OPTIONS";
                const id = version(res, op, `${i}`, r, {
                    certainty,
                    dropped: blocked || undefined,
                    reason: blocked
                        ? "NODE_OPTIONS cannot be set through GITHUB_ENV (runner block list)"
                        : kind === "state"
                          ? runs(stepId)
                              ? `STATE_${r.name ?? "<name>"} is visible only to the same action's pre/post (not modelled)`
                              : `STATE_${r.name ?? "<name>"} is visible only to the same action's later stages (its post entry)`
                          : post
                            ? POST
                            : undefined,
                    ...gone,
                });
                record(r, list, id, file, certainty);
                if (post) continue;
                if (kind === "env" && r.name === null && !dead) push(unnamed, scope, st);
                // Q2 (documented): from the next step of the job on.
                if (kind === "env" && r.name !== null && alive[i] && !blocked)
                    push(timelines, scope, {
                        name: r.name,
                        version: id,
                        index: st.index,
                        // A later version hides earlier ones only when it is surely written (Phase 5 contract).
                        kills: kills(r) && !st.cond,
                        certainty,
                    });
            }
        }
    }
    // Q4 (implementation: Global shared by composite inner steps, ExecutionContext.cs 414 / 501; later job steps rebuild
    // their env from it, StepsRunner.cs 108-112): what a composite action's GITHUB_ENV holds when it returns becomes the
    // calling job's (or calling action's) state after the calling step: one version there per returning version, fed on
    // return from that step (`exit`). Later steps read it like any job version, and so does a later invocation of an
    // action (at its calling step, `enter`): the only way two invocations exchange values. Nested actions first.
    const exported = new Set<string>();
    const exportAction = (action: string) => {
        if (exported.has(action)) return;
        exported.add(action);
        for (const t of owned.get(action) ?? []) if (calls.has(t.id)) exportAction(calls.get(t.id)!);
        const es = (timelines.get(action) ?? []).sort((a, b) => a.index - b.index);
        for (const s of callers.get(action) ?? []) {
            for (const name of new Set(es.map((e) => e.name)))
                for (const e of reaching(es, Infinity, name)) {
                    const certainty = s.cond && e.certainty === "definite" ? "conditional" : e.certainty;
                    const res = resource("env", s.owner, name, "");
                    const p = g.props(e.version);
                    const id = g.addNode({
                        id: nodeId("ResourceVersion", LANGUAGE, res, e.version, s.id),
                        layer: "state",
                        language: LANGUAGE,
                        type: "ResourceVersion",
                        file: g.node(s.id).file,
                        loc: loc(s.id),
                        name,
                        props: {
                            resource: res,
                            after: s.id,
                            operation: s.id,
                            order: p.order,
                            certainty,
                            content: p.content,
                            format: p.format,
                            delimiter: p.delimiter,
                            exported: e.version,
                        },
                    });
                    g.addEdge("DECLARES", res, id, { key: name });
                    resources.get(res)!.push(id);
                    g.addEdge("WRITES", s.id, id, { key: name, props: { kind: "append", channel: "GITHUB_ENV" } });
                    flow(e.version, id, {
                        kind: "value",
                        certainty,
                        via: "STATE",
                        channel: "environment",
                        call: "exit",
                        site: s.id,
                    });
                    push(timelines, s.owner, {
                        name,
                        version: id,
                        index: s.index,
                        kills: e.kills && !s.cond,
                        certainty,
                    });
                }
            if (unnamed.get(action)?.length) push(unnamed, s.owner, s);
        }
    };
    for (const action of callers.keys()) exportAction(action);
    for (const es of timelines.values()) es.sort((a, b) => a.index - b.index);
    const trees = new Map<string, { base: string; dir: string }>(); // file resource of a file set (`dir/**`) -> its dir
    const { extra, checkouts: placed } = summaries();
    files(extra);
    checkouts(placed);
    for (const list of resources.values()) {
        // Env versions in step order (a composite action's returning versions are made after the job's own).
        const at = (x: string) => steps.get(g.props(x).after as string)?.index ?? -1;
        if (list.length && g.props(g.props(list[0]).resource as string).kind === "env")
            list.sort((a, b) => at(a) - at(b));
        list.forEach((x, i) => {
            if (i) g.addEdge("PRECEDES", list[i - 1], x);
        });
    }
    // Q5: outputs a parsed program writes are no longer opaque; unknown records may set any other output too.
    for (const [stepId, out] of outputs) {
        for (const co of out.co) setProps(co, { opaque: false });
        if (out.unknown)
            for (const e of g.out(stepId, "DECLARES"))
                if (g.props(e.to).provider === provider(stepId)) setProps(e.to, { unknownWriters: true });
    }
    programOutputs();

    // ---- reads ----
    for (const r of reads) {
        const st = steps.get(r.context.step);
        if (!st) continue;
        // Q1/Q3 (implementation: ScriptHandler.cs 287-300): the runner re-exports its GITHUB_* / RUNNER_* variables over
        // the process environment; a shell read of one keeps the RunnerVariable it is bound to.
        const runnerBound = (r.boundTo ?? []).some((b) => g.node(b).type === "RunnerVariable");
        if (runnerBound && /^(GITHUB|RUNNER)_/.test(r.name)) continue;
        // J3 (ActionRunner.cs 249-258): a later stage of an action reads the state its earlier stages saved as STATE_<name>
        // (case kept, J5): a post entry, the versions its own step's main wrote (state is per step, Q7).
        if (r.context.stage === "post" && r.name.startsWith("STATE_")) {
            const res = nodeId("RunnerResource", LANGUAGE, "state", st.id, "", r.name.slice(6));
            for (const x of resources.get(res) ?? []) {
                flow(x, r.node, {
                    kind: r.kind ?? "value",
                    certainty: "possible",
                    via: "STATE",
                    channel: "environment",
                    ...(r.site ? { call: "enter", site: r.site } : {}),
                });
                g.addEdge("READS", r.reader ?? r.node, x, { key: r.name, props: { access: r.node } });
            }
        }
        read({
            ...r,
            // J1: a post entry runs after every step of the job.
            index: r.context.stage === "post" ? Infinity : st.index,
            st,
            // The runner sets CI only when the environment does not have it (ProcessInvoker.cs 284-289 at
            // b48fb9722f7a73c5ccdc6701d795c34c4158d81f, implementation; Q1 docs: "you can overwrite the value of the CI
            // variable"): a GITHUB_ENV record of CI makes the runner's value possible, as a job / workflow entry.
            bound: (r.boundTo ?? []).filter((b) => g.node(b).type !== "RunnerVariable" || r.name === "CI"),
        });
    }
    expressionReads();

    /** Whether a step of `owner` between the version's and step `index` writes GITHUB_ENV records of unknown name,
     * which may set any name (the version may be overwritten). */
    function hidden(owner: string, e: Entry, index: number) {
        return (unnamed.get(owner) ?? []).some((s) => s.index > e.index && s.index < index);
    }

    /** A read of NAME: the versions that reach it in its job or action, and in a composite action the caller's. */
    function read(
        r: EnvRead & { index: number; st: StepInfo | null; owner?: string; bound: string[]; ownEnv?: boolean }
    ) {
        const owner = r.st?.owner ?? r.owner!;
        // Q3 (implementation: StepsRunner.cs 108-129): the reading step's own env: beats GITHUB_ENV, except for the
        // expressions of that env: itself, which are evaluated against the env context before the step's env applies.
        if (r.st?.env.has(r.name) && !r.ownEnv) return;
        const reader = r.reader ?? r.node;
        const sites = callers.get(owner) ?? [];
        // Q4 (implementation: CompositeActionHandler.cs 268-283): the calling step's own env: wins inside the action.
        const shadowed = sites.filter((s) => s.env.has(r.name)).length;
        const intra =
            sites.length && shadowed === sites.length
                ? []
                : reaching(timelines.get(owner) ?? [], r.index, r.name, r.st?.always);
        const weak = shadowed > 0 || intra.length > 1 || r.certainty === "possible";
        const reached = intra.length > 0;
        for (const e of intra) {
            g.addEdge("FLOWS_TO", e.version, r.node, {
                props: {
                    kind: r.kind ?? "value",
                    certainty: weak || hidden(owner, e, r.index) ? "possible" : e.certainty,
                    via: "STATE",
                    channel: "environment",
                    ...(r.site ? { call: "enter", site: r.site } : {}),
                },
            });
            g.addEdge("READS", reader, e.version, { key: r.name, props: { access: r.node } });
        }
        // Q3: GITHUB_ENV beats workflow and job env: a YAML value bound to the read may be overwritten.
        // Nothing reaches: name the earlier steps whose GITHUB_ENV records have unknown names (for the boundary).
        const unknownWriters = [...new Set((unnamed.get(owner) ?? []).filter((s) => s.index < r.index))];
        if (!reached && unknownWriters.length) setProps(r.node, { unknownEnvWriters: unknownWriters.map((s) => s.id) });
        if (reached)
            for (const e of incoming(r.node, "FLOWS_TO"))
                if (r.bound.includes(e.from) && (JSON.parse(e.props!).site ?? undefined) === r.site) weaken(e);
        // Q4: a composite action reads the caller job's environment at the calling step (its ImplicitInput when the
        // action has one for this name, else the read itself, entered from that step).
        const implicit = g
            .out(owner, "DECLARES")
            .find((e) => e.key === `env.${r.name}` && g.node(e.to).type === "ImplicitInput")?.to;
        for (const s of sites) {
            if (s.env.has(r.name)) continue;
            const outer = reaching(timelines.get(s.owner) ?? [], s.index, r.name, s.always);
            const to = implicit ?? r.node;
            for (const e of outer)
                flow(e.version, to, {
                    kind: r.kind ?? "value",
                    certainty: outer.length > 1 || s.cond || hidden(s.owner, e, s.index) ? "possible" : e.certainty,
                    via: "STATE",
                    channel: "environment",
                    call: "enter",
                    site: s.id,
                });
            if (outer.length && implicit)
                for (const e of incoming(implicit, "FLOWS_TO")) if (JSON.parse(e.props!).site === s.id) weaken(e);
        }
    }

    /** `${{ env.NAME }}` (Q2, implementation: StepsRunner.cs 99-112 rebuild the env context from the job's global
     * environment before each step): references Phase 2 left `runtime`, references to a job / workflow EnvVar, and
     * undeclared references in a composite action. GITHUB_* names too: the env context shows what GITHUB_ENV set. */
    function expressionReads() {
        const exprOf = new Map<string, string>(); // expression AST node -> Expression
        for (const x of g.nodes.values()) {
            if (x.type !== "Expression" || x.language !== LANGUAGE) continue;
            const todo = g.out(x.id, "CONTAINS").map((e) => e.to);
            while (todo.length) {
                const n = todo.pop()!;
                exprOf.set(n, x.id);
                for (const e of g.out(n, "SON")) todo.push(e.to);
            }
        }
        for (const e of [...g.edges]) {
            if (e.rel !== "REFERS_TO" || !e.props) continue;
            const p = JSON.parse(e.props);
            if (p.context !== "env") continue;
            const target = g.node(e.to);
            const scope = target.type === "EnvVar" ? incoming(e.to, "DECLARES")[0]?.from : undefined;
            const name =
                p.resolution === "exact" && target.type === "EnvVar" && scope && g.node(scope).type !== "Step"
                    ? target.name
                    : p.resolution === "runtime" || (p.resolution === "dynamic" && p.reason)
                      ? (/^[^.[]+/.exec(p.unresolved ?? "")?.[0] ?? null)
                      : null;
            const expr = exprOf.get(e.from);
            if (!name || !expr) continue;
            // Where it is evaluated: in a step (its env, with, if, run), or after all steps (job / action outputs).
            const at = incoming(expr, "HAS_EXPRESSION")[0]?.from;
            const up = at ? ["DECLARES", "HAS_CONDITION", "EXECUTES"].flatMap((rel) => incoming(at, rel as Rel)) : [];
            const owner =
                at && steps.has(at)
                    ? at
                    : (
                          up.find((x) => steps.has(x.from)) ??
                          (g.node(at ?? expr).type === "Output" ? up.find((x) => owned.has(x.from)) : undefined)
                      )?.from;
            if (!owner) continue;
            const st = steps.get(owner) ?? null;
            read({
                // An expression in an entry of the step's own env: (Phase 7 Stage 5 fix, HIS-INJ03-001).
                ownEnv:
                    !!at && g.node(at).type === "EnvVar" && up.some((x) => x.from === owner && x.rel === "DECLARES"),
                node: e.from,
                name,
                context: { step: st?.id ?? owner, job: null },
                index: st?.index ?? Infinity,
                st,
                owner,
                bound: target.type === "EnvVar" ? [target.id] : [],
                reader: expr,
            });
        }
    }

    /**
     * Files (Q9, documented: WS https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax
     * "Each step ... has access to the workspace and filesystem"; VAR
     * https://docs.github.com/en/actions/reference/workflows-and-actions/variables, RUNNER_TEMP "is emptied at the
     * beginning and end of each job" (implementation: TempDirectoryManager.cs 27-46, JobRunner.cs 303 / 392); WS: a
     * GitHub-hosted job "runs in a fresh instance"): one resource per path and Job, shared by its steps and by the
     * inner steps of the local composite actions it calls (at the calling step, edges tagged with it); jobs never share
     * files (self-hosted workspace reuse, Q9 implementation PipelineDirectoryManager.cs 104-117, is not modelled; a
     * reusable workflow's jobs are jobs of their own, Q12, REUSE
     * https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations). Q11 (WS
     * matrix: "The workflow will run three jobs"): matrix legs are separate jobs, but one Job node stands for all of
     * them: one abstract scope, sound per leg because every leg runs the same steps; legs are never connected to each
     * other or to other jobs. A version holds immediately after its operation (no lifecycle delay, unlike env); reads
     * see the versions of earlier operations of the step (by order) and of earlier steps. Unknown paths: one symbolic
     * resource per operation, which reaches no other operation. Loops are not iterated for files (a write late in a
     * loop body does not reach a read earlier in it).
     */
    function files(extra: ResourceOperation[]) {
        const own = new Map<string, ResourceOperation[]>();
        for (const o of [...ops, ...extra])
            if (o.path.base !== "runner-file" && steps.has(o.context.step)) push(own, o.context.step, o);
        for (const list of own.values()) list.sort((a, b) => a.order - b.order || cmp(a.node, b.node));
        for (const [job, list] of owned) {
            if (g.node(job).type !== "Job") continue;
            // The job's operations in execution order; a composite action's at its calling step (one level), the
            // calling step outermost in its invocation chain.
            type Event = { op: ResourceOperation; chain: string[]; cond: boolean; at: number; always: boolean };
            const events: Event[] = [];
            // J1 (StepsRunner.cs 71-74): post entries of JavaScript actions run after every step, in reverse order,
            // under post-if (default always(): `always`, and conditional).
            const late: Event[][] = [];
            for (const s of list) {
                const mine: Event[] = [];
                late.unshift(mine);
                const add = (op: ResourceOperation, e: Omit<Event, "op">) =>
                    op.context.stage === "post"
                        ? mine.push({ op, ...e, cond: true, at: list.length, always: true })
                        : events.push({ op, ...e });
                for (const op of own.get(s.id) ?? [])
                    add(op, { chain: chainOf(op), cond: s.cond, at: s.index, always: s.always });
                for (const t of owned.get(calls.get(s.id) ?? "") ?? [])
                    for (const op of own.get(t.id) ?? [])
                        if (!op.caller || op.caller === s.id)
                            add(op, {
                                chain: chainOf(op, s.id),
                                cond: s.cond || t.cond,
                                at: s.index,
                                always: s.always || t.always,
                            });
            }
            events.push(...late.flat());
            // Resource -> the versions that may hold now; id "": the content at job start (made when first seen).
            // `n`: the event that made it (-1: job start); `at`: its job step.
            type Live = { id: string; certainty: string; n: number; at: number };
            const live = new Map<string, Live[]>();
            // Q10: versions an unconditional write of a later step replaced, which a step that may run after a failed
            // or skipped step (`always`) still sees: `by` is the replacing write's job step.
            const replaced = new Map<string, (Live & { by: number })[]>();
            let wild = -1; // the latest write to a path that is not static: it may have rewritten any file of the job
            const state = (res: string) => live.get(res) ?? [{ id: "", certainty: "definite", n: -1, at: -1 }];
            const current = (res: string, op: ResourceOperation) => {
                live.set(
                    res,
                    state(res).map((x) => (x.id ? x : { ...x, id: initial(res, op) }))
                );
                return live.get(res)!;
            };
            /** Phase 7: the files of the job under `dir` (an artifact upload, a cache save), as they are now: each
             * file and file set the job's operations touched so far, one list of alternatives per file. (The set's
             * own versions: its resource's.) */
            const inside = (self: string, base: PathRef["base"], dir: string, op: ResourceOperation) =>
                [...live.keys()].flatMap((r) => {
                    const t = trees.get(r);
                    const name = t?.dir ?? g.node(r).name!;
                    if (r === self || g.props(r).base !== base || !under(name, dir)) return [];
                    // UA1 / UA8: hidden files and directories are not uploaded unless include-hidden-files.
                    if (
                        op.summary?.hidden === false &&
                        isHidden(rel(name, dir) === "." ? posix.basename(name) : rel(name, dir))
                    )
                        return [];
                    return [current(r, { ...op, path: { base, text: name, tree: t ? true : undefined } })];
                });
            /** Phase 7: what file sets written (a download, a cache restore) after the file's own latest write may
             * hold at `name`: more alternatives for its content. */
            const covering = (self: string, base: string, name: string, own: Live[]) => {
                const latest = Math.max(-1, ...own.map((x) => x.n));
                return trees.size
                    ? [...live.entries()].flatMap(([r, xs]) => {
                          const t = trees.get(r);
                          return t && r !== self && t.base === base && under(name, t.dir)
                              ? xs.filter((x) => x.n > latest)
                              : [];
                      })
                    : [];
            };
            for (const [n, { op, chain, cond, at, always }] of events.entries()) {
                const { base, text, reason, tree } = op.path;
                const name = base === "unknown" ? null : tree ? treeName(text!) : text;
                const key = `${op.node}\0${chain.join(",")}`;
                // Rows of an action summary (Phase 7) carry its provenance; their nodes are per invocation already
                // (the artifact / cache version, the calling step's Argument), so their flows need no call tags.
                const prov = op.summary ? { source: "summary", model: op.summary.model, rule: op.summary.rule } : {};
                const res = resource("file", job, name, key, { base, reason, ...prov });
                if (tree && name !== null) trees.set(res, { base, dir: text! });
                const from = op.summary?.from;
                // A joined version keeps the props its producers share (one producer: all of them, as before).
                const shared = from
                    ? Object.fromEntries(
                          Object.entries(from[0].props).filter(([k, x]) => from.every((s) => s.props[k] === x))
                      )
                    : {};
                const more = { ...op.summary?.props, ...shared };
                const channel = op.summary?.channel ?? "file";
                const tagged = (call: "enter" | "exit") => (op.summary ? {} : tag(call, chain));
                const certainty = op.conditional ? "possible" : cond ? "conditional" : "definite";
                const weak = (xs: Live[], x: Live) => (xs.length > 1 || x.n < wild ? "possible" : x.certainty);
                if (op.kind === "read") {
                    const own: Live[] =
                        name === null
                            ? [
                                  {
                                      id: version(
                                          res,
                                          op,
                                          "",
                                          { name, known: false },
                                          {
                                              certainty: "possible",
                                              reason: "path not static: any file of the job's file system",
                                          },
                                          chain
                                      ),
                                      certainty: "possible",
                                      n,
                                      at,
                                  },
                              ]
                            : [
                                  ...current(res, op),
                                  ...(always ? (replaced.get(res) ?? []).filter((x) => x.by !== at) : []),
                              ];
                    // Alternatives of one content; a file set's read (tree) takes every file under it, each its own.
                    const groups =
                        name === null
                            ? [own]
                            : tree
                              ? [own, ...inside(res, base, text!, op)]
                              : [[...own, ...covering(res, base, text!, own)]];
                    for (const seen of groups)
                        for (const x of seen) {
                            // A version a summary wrote (a download's, a restore's file) makes the read summary-derived.
                            const by = g.props(x.id);
                            const from =
                                op.summary || by.source !== "summary"
                                    ? prov
                                    : { source: "summary", model: by.model, rule: by.rule };
                            g.addEdge("READS", op.reader ?? op.node, x.id, {
                                key: name ?? undefined,
                                props: { access: op.node, ...from },
                            });
                            if (op.flows !== false)
                                flow(x.id, op.node, {
                                    kind: "value",
                                    certainty: op.summary?.possible ? "possible" : weak(seen, x),
                                    via: "FILE",
                                    channel,
                                    ...tagged("enter"),
                                    ...from,
                                });
                        }
                    continue;
                }
                // Known content: the text's structure (the frontend leaves an opaque command's output undefined).
                const v = version(
                    res,
                    op,
                    "",
                    { name, known: op.content !== undefined },
                    { certainty, ...prov, ...more },
                    chain
                );
                const append = op.kind === "append";
                if (op.flows !== false)
                    for (const s of from ?? [{ value: op.value ?? op.node, props: {} }])
                        flow(s.value, v, {
                            kind: op.summary?.kind ?? (append ? "interpolate" : "value"),
                            // Several producers: each is one alternative of the content.
                            certainty: from && from.length > 1 ? "possible" : certainty,
                            via: "FILE",
                            channel,
                            ...tagged("exit"),
                            ...prov,
                            ...more,
                            ...s.props,
                        });
                g.addEdge("WRITES", op.node, v, {
                    key: name ?? undefined,
                    props: { kind: op.kind, channel: "file", ...prov },
                });
                if (name === null) {
                    wild = n;
                    continue;
                }
                // `>>` keeps the earlier content: the new version is it plus the written text.
                const before = append ? current(res, op) : state(res);
                if (append)
                    for (const x of before)
                        flow(x.id, v, {
                            kind: "interpolate",
                            certainty: weak(before, x),
                            via: "FILE",
                            channel: "file",
                        });
                // A version replaces the earlier ones when surely written: an unconditional write (`>` truncates
                // whatever it writes, `>>` keeps them inside the new version).
                const replaces = !op.conditional && !cond;
                // (An append's earlier versions already flow into its own: nothing to keep for `always` readers.)
                if (replaces && !append)
                    for (const x of before) if (x.id && x.at !== at) push(replaced, res, { ...x, by: at });
                live.set(res, [...(replaces ? [] : before), { id: v, certainty, n, at }]);
            }
        }
    }

    /** The content a file has at job start (read or appended before any write of the job). */
    function initial(res: string, op: ResourceOperation) {
        const { base, text, tree } = op.path;
        const id = nodeId("ResourceVersion", LANGUAGE, res, "initial");
        if (g.nodes.has(id)) return id;
        const snapshot = base === "workspace" && !tree && paths.has(text!) ? snapshotFile(text!) : null;
        g.addNode({
            id,
            layer: "state",
            language: LANGUAGE,
            type: "ResourceVersion",
            file: null,
            name: tree ? treeName(text!) : text,
            props: {
                resource: res,
                after: null,
                operation: null,
                order: -1,
                certainty: "definite",
                content: "initial",
                snapshot,
                // The workspace holds the repository only after a checkout (VAR GITHUB_WORKSPACE, Q9).
                assumption: base === "workspace" ? "assumed-checkout" : undefined,
                reason: tree
                    ? `files under ${text} at job start, other than those the analysed steps touch: ${base === "workspace" ? "the repository's files there, if any (assumed checkout), or files created outside the analysed steps" : base === "runner-temp" ? "none (RUNNER_TEMP is emptied at the start of each job, Q9)" : "the runner image's (content not modelled)"}`
                    : base === "workspace"
                      ? snapshot
                          ? undefined
                          : "not in the repository: absent at job start unless created outside the analysed steps"
                      : base === "runner-temp"
                        ? "RUNNER_TEMP is emptied at the start of each job (Q9): the file does not exist yet"
                        : "outside the workspace: the runner image's file (content not modelled)",
                ...(op.summary ? { source: "summary", model: op.summary.model, rule: op.summary.rule } : {}),
            },
        });
        g.addEdge("DECLARES", res, id, { key: text ?? undefined });
        resources.get(res)!.unshift(id);
        return id;
    }

    /** The repository snapshot's File at `path` (made here when no frontend parsed it). */
    function snapshotFile(path: string) {
        const id = nodeId("File", path);
        const repo = nodeId("Repository", "repository");
        if (!g.nodes.has(id)) {
            g.addNode({ id, layer: "repository", language: null, type: "File", file: path, name: path });
            if (g.nodes.has(repo)) g.addEdge("CONTAINS", repo, id, { idx: g.out(repo, "CONTAINS").length });
        }
        return id;
    }

    /**
     * Action summaries (Phase 7 Stage 4; rule ids from phase7-action-sources.md): what actions/checkout,
     * upload-artifact, download-artifact, dawidd6/action-download-artifact and actions/cache (with cache/save and
     * cache/restore) do to runner resources, only where Stage 2 resolved the step's `uses:` to a summary (CALLS_ACTION
     * `resolution: "summary"`): an unknown action or an unsupported version gets no resource operation. Artifacts belong
     * to the workflow run (UA7): scoped by the Workflow node (a reusable workflow's jobs and their caller's do not share
     * them, not modelled); caches to the Repository (CA11: the service's branch scopes are not modelled); checkouts to
     * the Job. A composite action's use counts at each calling job step (one level, as env); a cache use once. Returns
     * the file operations of the summaries, which files() orders with the programs' own: an upload's and a cache save's
     * reads of the files under their paths (into the artifact / cache version), a download's and a restore's writes
     * (from the versions they match), checkout's `<path>/.git/config`; and the checkouts, for checkouts(). Rows keep
     * Phase 5's ids and props where the behaviour is Phase 5's; every other row carries the summary's provenance.
     */
    function summaries(): { extra: ResourceOperation[]; checkouts: Checkout[] } {
        const extra: ResourceOperation[] = [];
        const done: Checkout[] = [];
        const needs = new Map<string, Set<string>>(); // job -> the jobs it needs, transitively
        const needed = (job: string): Set<string> => {
            if (!needs.has(job)) {
                needs.set(job, new Set());
                const all = new Set<string>();
                for (const e of g.out(job, "DEPENDS_ON")) {
                    if (g.node(e.to).type !== "Job") continue;
                    all.add(e.to);
                    needed(e.to).forEach((x) => all.add(x));
                }
                needs.set(job, all);
            }
            return needs.get(job)!;
        };
        type Use = {
            st: StepInfo;
            job: string | null; // its job (a cache use: null)
            site?: string; // the calling job step of a composite action's step
            index: number; // its job step's (for a composite action's step: the calling step's)
            cond: boolean;
            rm: ResourceModel;
            model: string; // the ActionModel node
            arg: (k: string) => string | null; // a `with:` scalar's text (`${{ }}` kept verbatim)
            argNode: (k: string) => string | undefined; // the Argument the step declares for an input
            possible?: string; // why the model may not hold for the ref (NV1): its rows are possible
        };
        const uses: Use[] = [];
        for (const st of steps.values()) {
            const edge = g
                .out(st.id, "CALLS_ACTION")
                .find((e) => (e.props ? JSON.parse(e.props) : {}).resolution === "summary");
            const call = edge ? JSON.parse(edge.props!) : undefined;
            const am = call ? g.props(call.model as string) : undefined;
            const rm = am && MODELS.find((m) => m.action === am.action && m.version === am.version)?.resource;
            if (!rm) continue;
            // NV1: a major tag of a model verified at one commit (REFERS_TO certainty possible) may name another commit.
            const ref = g.out(edge!.to, "REFERS_TO").find((e) => e.to === call.model);
            const possible = ref && JSON.parse(ref.props ?? "{}").certainty === "possible" ? NV1 : undefined;
            const yaml = g.out(st.id, "DERIVED_FROM")[0].to;
            const args = v.entries(v.get(yaml, "with")?.value ?? null);
            // Input names match case-insensitively (R3); the last duplicate key wins, as in YAML loaders.
            const arg = (k: string) => {
                const x = args.findLast((a) => a.key?.toLowerCase() === k)?.value ?? null;
                return x && v.isScalar(x) ? v.str(x) : null;
            };
            const argNode = (k: string) =>
                g.out(st.id, "DECLARES").findLast((e) => e.key?.toLowerCase() === k && g.node(e.to).type === "Argument")
                    ?.to;
            const at =
                g.node(st.owner).type === "Job"
                    ? [{ job: st.owner, site: undefined }]
                    : (callers.get(st.owner) ?? [])
                          .filter((s) => g.node(s.owner).type === "Job")
                          .map((s) => ({ job: s.owner, site: s.id }));
            for (const { job, site } of rm.kind === "cache" ? [{ job: null, site: undefined }] : at) {
                const by = site ? steps.get(site)! : undefined;
                uses.push({
                    st,
                    job,
                    site,
                    index: by?.index ?? st.index,
                    cond: st.cond || !!by?.cond,
                    rm,
                    model: call.model as string,
                    arg,
                    argNode,
                    possible,
                });
            }
        }
        const repo = nodeId("Repository", "repository");
        const workflow = (job: string) => incoming(job, "HAS_JOB")[0]?.from ?? job;
        const prov = (u: Use, rule: string[]) => ({ source: "summary", model: u.model, rule });
        const context = (st: StepInfo): ResourceOperation["context"] =>
            g.node(st.owner).type === "Job"
                ? { step: st.id, job: st.owner }
                : { step: st.id, job: null, action: st.owner };
        /** The step's own position: the Phase 5 operation its artifact / cache version is made for (ids kept). */
        const own = (u: Use): ResourceOperation => ({
            node: u.st.id,
            kind: "write",
            path: { base: "unknown", text: null },
            context: { step: u.st.id, job: u.job },
            order: 0,
            conditional: false,
            site: u.site,
        });
        /** A workflow's names a reference may use: its `name:`, its file path and file name. */
        const names = (wf: string) => {
            const path = String(g.props(wf).path ?? "");
            return [g.node(wf).name, path, posix.basename(path)].filter((x): x is string => !!x);
        };
        const triggers = (wf: string) => g.out(wf, "HAS_TRIGGER").map((e) => ({ id: e.to, name: g.node(e.to).name }));
        /** The workflows `on.workflow_run.workflows` names (by name). */
        const runOf = (wf: string) => {
            const t = triggers(wf).find((x) => x.name === "workflow_run");
            const pair = t && g.out(t.id, "DERIVED_FROM")[0]?.to;
            const body = pair ? v.deref(g.out(pair, "HAS_VALUE")[0]?.to ?? null) : null;
            const w = v.get(body, "workflows")?.value ?? null;
            return (v.isSeq(w) ? v.items(w).map((i) => v.str(i)) : [v.str(w)]).filter((x): x is string => !!x);
        };
        /** The job steps an operation runs at: its job's, or each calling job step of its composite action (`site`). */
        const positions = (o: ResourceOperation) => {
            const s = steps.get(o.context.step);
            if (!s || o.context.stage === "post") return [];
            return g.node(s.owner).type === "Job"
                ? [{ job: s.owner, index: s.index, site: undefined, s }]
                : (callers.get(s.owner) ?? [])
                      .filter((c) => g.node(c.owner).type === "Job" && (!o.caller || o.caller === c.id))
                      .map((c) => ({ job: c.owner, index: c.index, site: c.id as string | undefined, s }));
        };

        // ---- uploads (UA1, UA2, UA7) ----
        // `text`: the name's text (a template's `${{ }}` parts kept), null when not known; `k`: its position.
        type Upload = { u: Use; v: string; name: string | null; text: string | null; entries: string[]; k: number };
        const uploads: Upload[] = [];
        const byName = new Map<string, Upload[]>(); // static names; the others (template, not known) are `loose`
        const loose: Upload[] = [];
        for (const u of uses) {
            if (u.rm.kind !== "upload") continue;
            const raw = u.arg("name");
            // An omitted name is the action.yml default where the version's manifest states it (v7.0.2: `artifact`).
            const text = raw ?? u.rm.defaultName ?? null;
            const name = text !== null && !text.includes("${{") ? text : null;
            const res = resource("artifact", workflow(u.job!), name, `${u.st.id}\0${u.site ?? ""}`, {
                basis: "documented-action",
            });
            const lines = pathLines(u.arg("path"));
            const id = version(
                res,
                own(u),
                "",
                { name, known: false },
                {
                    path: u.arg("path") ?? undefined,
                    "retention-days": u.arg("retention-days") ?? undefined,
                    basis: "documented-action",
                    certainty: u.possible ? "possible" : u.cond ? "conditional" : "definite",
                    reason: u.possible,
                    lifecycle: "run",
                    defaultName: raw === null && name !== null ? true : undefined,
                    // D5: the default name is the manifest's (action.yml).
                    manifest: raw === null && name !== null ? g.props(u.model).manifest : undefined,
                    ...prov(u, u.rm.rules),
                }
            );
            g.addEdge("WRITES", u.st.id, id, {
                key: name ?? undefined,
                props: { kind: "write", channel: "artifact", ...prov(u, u.rm.rules) },
            });
            // UA2: entry names relative to the root (several paths: their common ancestor; one file given literally:
            // its directory; else the path), for the files the job's analysed steps touched before the upload. UA1 /
            // UA8: hidden files are left out unless include-hidden-files (the v4 line: only from v4.4.0, kept).
            const hidden = u.rm.hiddenFiles === "excluded" && !isTrue(u.arg("include-hidden-files"));
            const known = lines.every((l) => l.base === lines[0].base && l.base !== "unknown" && l.base !== "absolute");
            const top = known && lines.length > 1 ? lca(lines.map((l) => l.text!)) : null;
            const entries = new Set<string>();
            for (const l of known ? lines : [])
                for (const o of ops) {
                    const m = o.path.text;
                    if (o.path.base !== l.base || m === null || o.path.tree || !under(m, l.text!)) continue;
                    // Before the upload: at an earlier job step, or at an earlier inner step of its composite invocation.
                    const before = (p: ReturnType<typeof positions>[number]) =>
                        p.job === u.job &&
                        (p.index < u.index ||
                            (u.site !== undefined &&
                                p.site === u.site &&
                                p.s.owner === u.st.owner &&
                                p.s.index < u.st.index));
                    if (!positions(o).some(before)) continue;
                    const e = top !== null ? rel(m, top) : m === l.text ? posix.basename(m) : rel(m, l.text!);
                    if (!(hidden && isHidden(e))) entries.add(e);
                }
            lines.forEach((l, k) =>
                extra.push({
                    node: id,
                    reader: u.st.id,
                    kind: "read",
                    path: treePath(l),
                    context: context(u.st),
                    order: k,
                    conditional: false,
                    caller: u.site,
                    summary: {
                        model: u.model,
                        rule: u.rm.rules,
                        channel: "artifact",
                        hidden: hidden ? false : undefined,
                        possible: u.possible ? true : undefined,
                    },
                })
            );
            const up = { u, v: id, name, text, entries: [...entries].sort(), k: uploads.length };
            uploads.push(up);
            if (name !== null) push(byName, name, up);
            else loose.push(up);
        }
        const MATCH: Record<string, string> = {
            "template-compatible":
                "the upload's name is a template this name may instantiate (its ${{ }} parts: any text)",
            "unknown-name": "the upload's name is not known (no default name at every tag of its version line)",
        };

        // ---- downloads (DA1-DA3, DA5, S1.1; DW1, DW5, DW6) ----
        for (const u of uses) {
            if (u.rm.kind !== "download") continue;
            const rm = u.rm;
            const official = rm.selection === "official";
            const raw = u.arg("name");
            const regexp = !official && isTrue(u.arg("name_is_regexp"));
            const named = !!raw; // a name is given: one artifact into path itself (DA3 / DW6)
            const name = raw && !raw.includes("${{") && !regexp ? raw : null;
            const wf = workflow(u.job!);
            const repoArg = u.arg(official ? "repository" : "repo");
            const otherRepo = repoArg !== null && !/^\$\{\{\s*github\.repository\s*\}\}$/.test(repoArg.trim());
            const token = !!u.arg("github-token")?.trim();
            const runId = u.arg("run-id");
            // DA5: repository and run-id count only with a non-empty github-token (else this run); DW1: the run the
            // service search picks (by run_id, or among the runs of `workflow`, by default this workflow's).
            const external = official ? token && otherRepo : otherRepo;
            const cross =
                !official || (token && runId !== null && !/^\$\{\{\s*github\.run_id\s*\}\}$/.test(runId.trim()));
            type Producer = { w: Upload; certainty: string; match: string; run: "same" | "other" };
            const found: Producer[] = [];
            const listed = runOf(wf);
            // Only the uploads whose names may equal the download's (B2: a template or an unknown name may).
            const candidates =
                name === null ? uploads : [...(byName.get(name) ?? []), ...loose].sort((a, b) => a.k - b.k);
            for (const w of external ? [] : candidates) {
                const m =
                    name === null
                        ? "any-name"
                        : w.name !== null
                          ? "name"
                          : w.text === null
                            ? "unknown-name"
                            : compatible(name, w.text)
                              ? "template-compatible"
                              : null;
                if (m === null) continue;
                const pw = workflow(w.u.job!);
                // Phase 5: this run's uploads; a job waits for the uploading job through `needs` (an upload not yet done
                // is unseen); in job step order (inside one invocation of a composite action: inner order).
                const same = w.u.job === u.job;
                const first =
                    w.u.index < u.index ||
                    (w.u.index === u.index &&
                        w.u.site === u.site &&
                        w.u.st.owner === u.st.owner &&
                        w.u.st.index < u.st.index);
                const unseen = pw === wf && (same ? !first : needed(w.u.job!).has(u.job!));
                if (!cross) {
                    if (pw !== wf || unseen) continue;
                    const ordered = same || needed(u.job!).has(w.u.job!);
                    const certainty =
                        ordered && m === "name" && !u.possible ? String(g.props(w.v).certainty) : "possible";
                    const reason =
                        name === null
                            ? "no static name: any artifact of the run"
                            : m !== "name"
                              ? MATCH[m]
                              : ordered
                                ? (u.possible ?? "")
                                : "the downloading job does not need the uploading job: it may run first";
                    g.addEdge("READS", u.st.id, w.v, {
                        key: w.name ?? undefined,
                        props: {
                            access: u.st.id,
                            channel: "artifact",
                            certainty,
                            reason: reason || undefined,
                            site: u.site,
                            // B2: rows Phase 5 never made carry the match and the summary's provenance.
                            ...(m in MATCH ? { match: m, ...prov(u, rm.rules) } : {}),
                        },
                    });
                    found.push({ w, certainty, match: m, run: "same" });
                    continue;
                }
                const wfArg = u.arg("workflow")?.trim() ?? null;
                const fixed = !official && wfArg !== null && !wfArg.includes("${{");
                // Another run: of another workflow (DA5 run-id; dawidd6 run_id or a computed workflow), of the workflow
                // dawidd6 names, or (dawidd6 with neither) a previous run of this workflow (DW1).
                const searched = official || wfArg !== null || u.arg("run_id") !== null;
                // A run id (DA5 run-id, DW1 run_id) or a computed workflow names a run of any workflow of the
                // repository, this one included (an earlier run of it, or this run itself: then only the uploads this
                // run has made, as Phase 5 sees them).
                const byRunId = official || u.arg("run_id") !== null;
                if (fixed ? !names(pw).includes(wfArg) : !searched && pw !== wf) continue;
                if (byRunId && unseen) continue;
                const evidence =
                    fixed || !searched || names(pw).some((x) => listed.includes(x)) ? "name+workflow" : "name";
                const match = m === "name" ? evidence : m;
                g.addEdge("READS", u.st.id, w.v, {
                    key: w.name ?? undefined,
                    props: official
                        ? {
                              access: u.st.id,
                              channel: "artifact",
                              certainty: "possible",
                              reason: "downloaded from another workflow run (run-id): any run that uploads this name",
                              site: u.site,
                              match,
                              ...prov(u, ["DA5"]),
                          }
                        : {
                              access: u.st.id,
                              channel: "artifact",
                              certainty: "possible",
                              reason: "from the run the service search picks at run time (DW1)",
                              site: u.site,
                              match,
                              ...prov(u, ["DW1", "DW5"]),
                          },
                });
                found.push({ w, certainty: "possible", match, run: "other" });
            }
            const dest = actionPath(u.arg("path"));
            const p = prov(u, rm.rules);
            let order = 0;
            const write = (path: PathRef, from: { value: string; props: Record<string, unknown> }[], cond: boolean) =>
                extra.push({
                    node: u.st.id,
                    kind: "write",
                    path,
                    context: context(u.st),
                    order: order++,
                    conditional: cond || !!u.possible,
                    value: from[0].value,
                    caller: u.site,
                    summary: {
                        model: u.model,
                        rule: rm.rules,
                        channel: "artifact",
                        props: u.possible ? { reason: u.possible } : {},
                        from,
                    },
                });
            if (!found.length) {
                // No upload the download can see: the files come from an artifact outside the analysed workflows.
                const res = resource("artifact", wf, name, `${u.st.id}\0${u.site ?? ""}`, { base: "external", ...p });
                const ext = version(
                    res,
                    { ...own(u), kind: "read" },
                    "external",
                    { name, known: false },
                    {
                        certainty: "possible",
                        origin: "external",
                        reason: external
                            ? "downloaded from another repository"
                            : name !== null
                              ? "no upload the download can see in the analysed workflows can have this name"
                              : "no upload the download can see in the analysed workflows",
                        ...p,
                    }
                );
                write(treePath(dest), [{ value: ext, props: { origin: "external" } }], false);
                continue;
            }
            const merge = isTrue(u.arg(official ? "merge-multiple" : "merge_multiple"));
            const skip = !official && isTrue(u.arg("skip_unpack"));
            // Into `path` itself, or each artifact into path/<artifact name>: DA3 (v8: also when exactly one artifact
            // matched, unknown here), S1.1 (v4: merge-multiple only from v4.1.0), DW6 (v6 / v2.27.0; v28).
            const layouts: ("path" | "path/<name>")[] =
                rm.layout === "v8"
                    ? named || merge
                        ? ["path"]
                        : ["path", "path/<name>"]
                    : rm.layout === "v4"
                      ? named
                          ? ["path"]
                          : merge
                            ? ["path", "path/<name>"]
                            : ["path/<name>"]
                      : skip || (named && (!regexp || (rm.layout === "dawidd6-v28" && merge)))
                        ? ["path"]
                        : ["path/<name>"];
            // P2: one joined version per destination path, fed by every matched upload (each FLOWS_TO with its own
            // match), not one per upload: n same-name downloads in a job then leave n versions, not n².
            const joins = new Map<
                string,
                { path: PathRef; cond: boolean; from: { value: string; props: Record<string, unknown> }[] }
            >();
            const join = (path: PathRef, value: string, cond: boolean, props: Record<string, unknown>) => {
                const k = `${path.base}\0${path.text}\0${path.tree ?? ""}\0${path.reason ?? ""}`;
                const j = joins.get(k) ?? { path, cond: false, from: [] };
                joins.set(k, j);
                j.cond ||= cond;
                j.from.push({ value, props });
            };
            for (const f of found)
                for (const layout of layouts) {
                    const dir =
                        dest.base === "unknown"
                            ? null
                            : layout === "path"
                              ? dest.text!
                              : f.w.name === null
                                ? null
                                : posix.join(dest.text!, f.w.name);
                    const cond =
                        f.certainty === "possible" || layouts.length > 1 || (layout === "path" && found.length > 1);
                    const props = { match: f.match, run: f.run, layout };
                    if (dir === null) {
                        join(
                            { base: "unknown", text: null, reason: dest.reason ?? "artifact name not static" },
                            f.w.v,
                            cond,
                            props
                        );
                        continue;
                    }
                    // The set first: a known file written after it is more specific than the set (covering()).
                    join({ base: dest.base, text: dir, tree: true }, f.w.v, cond, props);
                    if (!skip)
                        for (const e of f.w.entries)
                            join({ base: dest.base, text: posix.join(dir, e) }, f.w.v, cond, props);
                }
            for (const j of joins.values()) write(j.path, j.from, j.cond);
        }

        // ---- caches (CA2, CA3, CA6, CA7, CA9, CA11, CA12) ----
        type Saved = { v: string; key: string | null; k: number };
        const saved: Saved[] = [];
        for (const u of uses) {
            if (u.rm.kind !== "cache" || !u.rm.save) continue;
            const save = u.rm.save;
            // Identity: the key's text, `${{ }}` parts kept verbatim (a template's values are not known).
            const key = u.arg("key");
            const template = key?.includes("${{") ? true : undefined;
            const res = resource("cache", repo, key, `${u.st.id}\0${u.site ?? ""}`, {
                basis: "documented-action",
                ...(template ? { template, ...prov(u, ["CA2"]) } : {}),
            });
            const post = save.stage === "post";
            // CA12: in the default branch's scope, a save is refused for runs of these triggers (read-only access).
            const wfs =
                g.node(u.st.owner).type === "Job"
                    ? [workflow(u.st.owner)]
                    : (callers.get(u.st.owner) ?? []).map((s) => workflow(s.owner));
            const refused = [...new Set(wfs.flatMap((w) => triggers(w).map((t) => t.name ?? "")))]
                .filter((t) => DEFAULT_BRANCH_EVENTS.has(t))
                .sort();
            const id = version(
                res,
                own(u),
                "",
                { name: key, known: false },
                {
                    path: u.arg("path") ?? undefined,
                    "restore-keys": u.arg("restore-keys") ?? undefined,
                    basis: "documented-action",
                    certainty: post || u.possible ? "possible" : u.cond ? "conditional" : "definite",
                    reason:
                        [post ? "saved after the job on a cache miss, when the job succeeds" : "", u.possible ?? ""]
                            .filter(Boolean)
                            .join("; ") || undefined,
                    lifecycle: "repository-branch",
                    template,
                    condition: save.condition,
                    saveRefusedOn: refused.length ? refused : undefined,
                    ...prov(u, [...save.rules, ...(refused.length ? ["CA12"] : [])]),
                }
            );
            g.addEdge("WRITES", u.st.id, id, {
                key: key ?? undefined,
                props: { kind: "write", channel: "cache", ...prov(u, save.rules) },
            });
            pathLines(u.arg("path")).forEach((l, k) =>
                extra.push({
                    node: id,
                    reader: u.st.id,
                    kind: "read",
                    path: treePath(l),
                    context: { ...context(u.st), ...(post ? { stage: "post" as const } : {}) },
                    order: 100 + k,
                    conditional: false,
                    summary: {
                        model: u.model,
                        rule: save.rules,
                        channel: "cache",
                        possible: u.possible ? true : undefined,
                    },
                })
            );
            saved.push({ v: id, key, k: saved.length });
        }
        // Index (P1): static keys sorted, for the prefix ranges of static restore keys; templates are compared each.
        const statics = saved
            .filter((w) => w.key !== null && !w.key.includes("${{"))
            .sort((a, b) => cmp(a.key!, b.key!));
        const templates = saved.filter((w) => w.key?.includes("${{"));
        const prefixed = (x: string) => {
            let lo = 0;
            for (let hi = statics.length; lo < hi;) {
                const mid = (lo + hi) >> 1;
                if (cmp(statics[mid].key!, x) < 0) lo = mid + 1;
                else hi = mid;
            }
            const out: Saved[] = [];
            for (let i = lo; i < statics.length && statics[i].key!.startsWith(x); i++) out.push(statics[i]);
            return out;
        };
        const REASON: Record<string, string> = {
            prefix: "a restore key is a prefix of the saved key (CA2); scope and eviction depend on the service (CA11, CA14)",
            "same-template":
                "the same key template (its values are not known): scope and eviction depend on the service (CA11, CA14)",
            "template-compatible":
                "a key template whose ${{ }} parts (any text) may make the keys match exactly or as a prefix (CA2); scope and eviction depend on the service (CA11, CA14)",
        };
        for (const u of uses) {
            if (u.rm.kind !== "cache" || !u.rm.restore) continue;
            const key = u.arg("key");
            // CA2: the key, then each restore key, matched exactly and then as a prefix.
            const keys = [key, ...(u.arg("restore-keys") ?? "").split("\n").map((l) => l.trim())].filter(
                (x): x is string => !!x
            );
            const hits: { v: string; match: string }[] = [];
            const candidates =
                key === null
                    ? []
                    : keys.some((x) => x.includes("${{"))
                      ? saved
                      : [...new Set([...keys.flatMap(prefixed), ...templates])].sort((a, b) => a.k - b.k);
            for (const w of candidates) {
                if (key === null || w.key === null) continue;
                // I1: `${{ }}` parts as any text; keys differing only in case never match (server matching not
                // verified, NV3).
                const match =
                    key === w.key
                        ? key.includes("${{")
                            ? "same-template"
                            : "exact-key"
                        : keys.some((x) => w.key!.startsWith(x))
                          ? "prefix"
                          : keys.some((x) => compatible(`${x}\${{}}`, w.key!))
                            ? "template-compatible"
                            : null;
                if (!match) continue;
                hits.push({ v: w.v, match });
                g.addEdge("READS", u.st.id, w.v, {
                    key: w.key,
                    props:
                        match === "exact-key"
                            ? {
                                  access: u.st.id,
                                  channel: "cache",
                                  certainty: "possible",
                                  reason: "cache scope depends on branch and key matching",
                                  site: u.site,
                              }
                            : {
                                  access: u.st.id,
                                  channel: "cache",
                                  certainty: "possible",
                                  reason: REASON[match],
                                  site: u.site,
                                  match,
                                  ...prov(u, ["CA2", "CA11"]),
                              },
                });
            }
            if (!hits.length) {
                // Neither a guaranteed hit nor a guaranteed miss: what the restore writes is not known.
                const res = resource("cache", repo, null, `${u.st.id}\0restore`, {
                    base: "unmatched",
                    ...prov(u, ["CA2"]),
                });
                const x = version(
                    res,
                    { ...own(u), kind: "read" },
                    "unmatched",
                    { name: key, known: false },
                    {
                        certainty: "possible",
                        origin: "cache-unknown",
                        match: "unknown",
                        reason: "no saved entry with a comparable key in the analysed workflows",
                        ...prov(u, ["CA2", "CA11"]),
                    }
                );
                hits.push({ v: x, match: "unknown" });
            }
            // P1: one joined version per path, fed by every hit (each FLOWS_TO with its own match), not one per hit.
            const from = hits.map((h) => ({ value: h.v, props: { match: h.match } }));
            pathLines(u.arg("path")).forEach((l, order) =>
                extra.push({
                    node: u.st.id,
                    kind: "write",
                    path: treePath(l),
                    context: context(u.st),
                    order,
                    conditional: true, // a miss (or lookup-only, CA4) writes nothing
                    value: from[0].value,
                    summary: {
                        model: u.model,
                        rule: u.rm.rules,
                        channel: "cache",
                        props: u.possible ? { reason: u.possible } : {},
                        from,
                    },
                })
            );
        }

        // ---- checkouts (CO1, CO2, CO4-CO6) ----
        for (const u of uses) {
            if (u.rm.kind !== "checkout") continue;
            const repository = u.arg("repository");
            const ref = u.arg("ref");
            const r = ref?.trim() ?? "";
            const self = !repository?.trim() || /^\$\{\{\s*github\.repository\s*\}\}$/.test(repository.trim());
            // CO2: only the workflow repository without a ref is the triggering commit (the snapshot Phases 4-6 assume).
            const revision = !self
                ? "other-repository"
                : !r
                  ? "event"
                  : r.includes("${{")
                    ? "expression"
                    : /^[0-9a-f]{40}$/i.test(r)
                      ? "sha"
                      : "named-ref";
            const snapshot = revision === "event" ? "assumed" : "not-assumed";
            const dest = actionPath(u.arg("path"));
            const dir = dest.base === "workspace" ? dest.text : null; // CO1: anywhere else, the action fails
            const p = prov(u, u.rm.rules);
            const res = resource("checkout", u.job!, dir, `${u.st.id}\0${u.site ?? ""}`, { base: "workspace", ...p });
            const id = version(
                res,
                { ...own(u), path: dest },
                "",
                { name: dir, known: false },
                {
                    certainty: u.possible ? "possible" : u.cond ? "conditional" : "definite",
                    repository: repository ?? undefined,
                    ref: ref ?? undefined,
                    path: dir ?? undefined,
                    revision,
                    snapshot,
                    reason:
                        [dir === null ? "destination not static or outside the workspace (CO1)" : "", u.possible ?? ""]
                            .filter(Boolean)
                            .join("; ") || undefined,
                    ...p,
                }
            );
            g.addEdge("WRITES", u.st.id, id, {
                key: dir ?? undefined,
                props: { kind: "write", channel: "checkout", ...p },
            });
            done.push({
                job: u.job!,
                index: u.index,
                dest: dir,
                v: id,
                model: u.model,
                rule: u.rm.rules,
                snapshot,
                ref,
                repository,
            });
            // CO4 / CO5: the token goes into <path>/.git/config and stays there for the job's later steps unless
            // persist-credentials is false (default true); CO6: the post step removes it. Recorded, never content.
            // Checkout input-helper.ts:167-168: persisted iff the text upper-cased is TRUE (absent: default true, R2).
            const persist = u.arg("persist-credentials")?.trim() ?? null;
            const dynamic = persist?.includes("${{") ?? false;
            if (dir === null || (persist !== null && !dynamic && persist.toUpperCase() !== "TRUE")) continue;
            const token = u.argNode("token");
            const config: PathRef = { base: "workspace", text: posix.join(dir, ".git/config") };
            extra.push({
                node: u.st.id,
                kind: "write",
                path: config,
                context: context(u.st),
                order: 1,
                conditional: dynamic || !!u.possible,
                value: token,
                flows: token ? undefined : false,
                caller: u.site,
                summary: {
                    model: u.model,
                    rule: ["CO4", "CO5"],
                    channel: "git-config",
                    kind: "transform",
                    props: { token: token ? undefined : "${{ github.token }} (default, R2)" },
                },
            });
            extra.push({
                node: u.st.id,
                kind: "write",
                path: config,
                context: { ...context(u.st), stage: "post" },
                order: 2,
                conditional: false,
                flows: false,
                caller: u.site,
                summary: { model: u.model, rule: ["CO6"], channel: "git-config", props: { credentials: "removed" } },
            });
        }
        return { extra, checkouts: done };
    }

    /**
     * What the checkouts put in the workspace (CO1, CO2), additive to Phases 4-6: each initial version of a workspace
     * file (or file set) of a job under a checkout's destination gets the checkout's version as its origin, which says
     * whether the content is the snapshot (`revision: event`) or another revision; each script or local action a job
     * step runs from under a destination after the checkout READS that version (`snapshot`, and for another revision
     * the reason). A local action or script Phases 4-6 left unresolved under `path: P` (P not the root) of a checkout
     * of the triggering commit possibly is the repository's file at its path inside P (REFERS_TO, possible); never
     * when the checkout is of another revision. Nothing is re-resolved; checked-out files are not code that runs here.
     * Not followed: a composite action's inner steps, shell files run by scripts, github-script `require`.
     */
    function checkouts(list: Checkout[]) {
        if (!list.length) return;
        const byJob = new Map<string, Checkout[]>();
        for (const c of list) push(byJob, c.job, c);
        const depth = (d: string) => (d === "." ? 0 : d.split("/").length);
        /** The checkouts into the most specific destination holding `path`, before job step `index`. */
        const effective = (job: string, path: string, index: number) => {
            const xs = (byJob.get(job) ?? []).filter((c) => c.dest !== null && c.index < index && under(path, c.dest));
            const best = Math.max(-1, ...xs.map((c) => depth(c.dest!)));
            return xs.filter((c) => depth(c.dest!) === best);
        };
        const prov = (c: Checkout) => ({ source: "summary", model: c.model, rule: c.rule });
        for (const [res, versions] of resources) {
            const p = g.props(res);
            if (p.kind !== "file" || p.base !== "workspace" || !byJob.has(p.scope as string)) continue;
            const init = nodeId("ResourceVersion", LANGUAGE, res, "initial");
            if (!versions.includes(init)) continue;
            const cs = effective(p.scope as string, trees.get(res)?.dir ?? g.node(res).name!, Infinity);
            // I6: the content at job start is the checkout's, so Phase 5's snapshot assumption no longer holds as such.
            const other = cs.filter((c) => c.snapshot === "not-assumed");
            if (other.length) {
                const all = other.length === cs.length;
                setProps(init, {
                    assumption: all ? "not-snapshot" : "possibly-not-snapshot",
                    checkout: cs.map((c) => g.props(c.v).operation),
                    ...(all
                        ? {
                              snapshot: undefined,
                              reason: `checked out from ${other.map((c) => c.ref ?? c.repository ?? "another revision").join(" or ")}: that revision's content, if any, not the snapshot`,
                          }
                        : {}),
                });
            }
            for (const c of cs)
                flow(c.v, init, {
                    kind: "value",
                    certainty: cs.length > 1 ? "possible" : String(g.props(c.v).certainty),
                    via: "FILE",
                    channel: "checkout",
                    ...prov(c),
                });
        }
        const actionAt = new Map<string, string>(); // directory -> local action definition
        for (const n of g.nodes.values())
            if (n.type === "Action" && n.language === LANGUAGE && n.file) actionAt.set(posix.dirname(n.file), n.id);
        const stepOf = (id: string) => {
            for (let cur: string | undefined = id, i = 0; cur && i < 64; i++) {
                if (steps.has(cur)) return steps.get(cur)!;
                cur = (incoming(cur, "CONTAINS")[0] ?? incoming(cur, "EXECUTES")[0])?.from;
            }
            return undefined;
        };
        const sites: { site: string; target: string; st: StepInfo }[] = [];
        for (const e of g.edges) {
            const t = g.node(e.to);
            if (e.rel === "CALLS_ACTION" && steps.has(e.from)) {
                if (t.type === "Action" || (t.type === "UnresolvedReference" && t.name?.startsWith("./")))
                    sites.push({ site: e.from, target: e.to, st: steps.get(e.from)! });
            } else if (e.rel === "CALLS_SCRIPT" && (t.type === "File" || t.type === "UnresolvedReference")) {
                const st = stepOf(e.from);
                if (st) sites.push({ site: e.from, target: e.to, st });
            } else if (e.rel === "RESOLVES_TO") {
                // A configured command reads its configuration file.
                const st = stepOf(e.from);
                if (st)
                    sites.push({
                        site: e.from,
                        target: t.type === "UnresolvedReference" ? e.to : g.out(e.to, "DERIVED_FROM")[0].to,
                        st,
                    });
            }
        }
        const seen = new Set<string>();
        for (const { site, target, st } of sites) {
            if (g.node(st.owner).type !== "Job" || !byJob.has(st.owner) || seen.has(`${site}\0${target}`)) continue;
            seen.add(`${site}\0${target}`);
            const t = g.node(target);
            const tp = g.props(target);
            const path =
                t.type === "File"
                    ? t.name
                    : t.type === "Action"
                      ? posix.dirname(t.file!)
                      : tp.kind === "action"
                        ? posix.normalize(t.name!.slice(2)).replace(/\/$/, "") || "."
                        : (/^no file (.+) in the repository$/.exec(String(tp.reason))?.[1] ?? null);
            if (!path || path.startsWith("/") || path === ".." || path.startsWith("../")) continue;
            const c = effective(st.owner, path, st.index).sort((a, b) => b.index - a.index)[0];
            if (!c) continue;
            const inside = rel(path, c.dest!);
            g.addEdge("READS", site, c.v, {
                key: inside,
                props: {
                    access: target,
                    path: inside,
                    snapshot: c.snapshot,
                    reason:
                        c.snapshot === "assumed"
                            ? undefined
                            : `checked out from ${c.ref ?? c.repository ?? "another revision"}, not the snapshot`,
                    ...prov(c),
                },
            });
            if (t.type !== "UnresolvedReference" || c.snapshot !== "assumed" || c.dest === ".") continue;
            // CO1 / CO2: the checkout places the repository's `inside` at P/inside (possible: a step may change it).
            const to =
                tp.kind === "action" ? actionAt.get(inside) : paths.has(inside) ? snapshotFile(inside) : undefined;
            if (to)
                g.addEdge("REFERS_TO", target, to, {
                    props: {
                        resolution: "checkout-path",
                        certainty: "possible",
                        checkout: c.v,
                        path: inside,
                        ...prov(c),
                    },
                });
        }
    }

    /** A run step's EXECUTES of its Script (not a github-script step's of its parsed script, Phase 7). */
    function runs(stepId: string) {
        return g.out(stepId, "EXECUTES").find((e) => g.node(e.to).type === "Script");
    }
    /** Whose outputs a step's records set: its command's, a JavaScript action's (callee) or, for a github-script step
     * (an external action whose script is analysed, Phase 7 GS7), the external action's. */
    /** Phase 7 (Stage 5): a github-script step whose script is analysed writes its outputs itself (GS5: result; GS7:
     * core.setOutput), like a local JavaScript action's program (Phase 6). Phase 2 resolved its `steps.<id>.outputs`
     * references as external (bound to the action's output identity); an output the script's records write, or one
     * no part of the step can write, is the program's instead: the binding to the external identity goes and the
     * reference is exact. The external binding stays for an output the step may still write unseen: by a record whose
     * name is not static, or through an operation with an unknown effect (actions/effects.ts). */
    function programOutputs() {
        let byFile: Map<string, string[]> | null = null;
        const unknownEffect = (module: string) => {
            if (!byFile) {
                byFile = new Map();
                for (const n of g.nodes.values())
                    if (n.language === "javascript" && n.file !== null) {
                        const a = byFile.get(n.file);
                        if (a) a.push(n.id);
                        else byFile.set(n.file, [n.id]);
                    }
            }
            // Embedded rows still carry their module's key as `file` here (generate.ts relocates them last).
            const files = [g.node(module).file!];
            for (let i = 0; i < files.length; i++)
                for (const id of byFile.get(files[i]) ?? []) {
                    const n = g.node(id);
                    const p = g.props(id);
                    if (
                        ["OpaqueCall", "ChildProcess", "FileWrite"].includes(n.type) &&
                        p.base !== "runner-file" &&
                        mayWrite(jsEffect({ type: n.type, props: p }), "GITHUB_OUTPUT")
                    )
                        return true;
                    for (const e of g.out(id, "IMPORTS")) {
                        const m = g.node(e.to);
                        if (m.type === "Module" && !files.includes(m.file!)) files.push(m.file!);
                    }
                }
            return false;
        };
        const drop = new Set<EdgeRow>();
        for (const st of steps.values()) {
            const module = g.out(st.id, "EXECUTES").find((e) => e.key === "script")?.to;
            if (!module || g.node(module).type !== "Module") continue;
            const out = outputs.get(st.id);
            let unseen: boolean | null = null;
            for (const e of g.out(st.id, "DECLARES")) {
                const co = e.to;
                const binds = incoming(co, "BINDS_OUTPUT");
                if (g.node(co).type !== "CallOutput" || !binds.length) continue;
                if (!out?.co.has(co)) {
                    unseen ??= !!out?.unknown || unknownEffect(module);
                    if (unseen) continue;
                }
                for (const b of binds) drop.add(b);
                for (const f of incoming(co, "FLOWS_TO")) if (binds.some((b) => b.from === f.from)) drop.add(f);
                for (const r of [...incoming(co, "REFERS_TO"), ...incoming(co, "READS")]) {
                    const p = JSON.parse(r.props ?? "{}");
                    if (p.resolution === "external") r.props = JSON.stringify({ ...p, resolution: "exact" });
                }
                setProps(co, { program: "analysed" });
            }
        }
        if (drop.size) g.removeEdges(drop);
    }

    function provider(stepId: string) {
        if (runs(stepId)) return "command";
        return g.out(stepId, "EXECUTES").some((e) => e.key === "script") ? "external" : "callee";
    }

    /** The output `name` of a run step: the CallOutput Phase 2 created for a reference, else a new one. For a step that
     * calls a JavaScript action (Phase 6), its site CallOutput {provider: callee} (bind(): a declared output, or one
     * semantics.ts made for a reference to an undeclared one), else a new one in that id scheme (J4: undeclared outputs
     * are readable, FileCommandManager.cs 328-351). */
    function commandOutput(s: StepInfo, name: string) {
        const lower = name.toLowerCase();
        const exec = runs(s.id);
        const kind = provider(s.id);
        const known = g
            .out(s.id, "DECLARES")
            .find((e) => g.props(e.to).provider === kind && g.node(e.to).name?.toLowerCase() === lower);
        if (known) return known.to;
        if (!exec) {
            const yaml = g.out(s.id, "DERIVED_FROM")[0].to;
            const uses = v.get(yaml, "uses")?.value ?? yaml;
            const id = g.addNode({
                id: nodeId("CallOutput", LANGUAGE, uses, `${s.id}/out/${lower}`),
                layer: "semantic",
                language: LANGUAGE,
                type: "CallOutput",
                file: g.node(uses).file,
                loc: loc(uses),
                name,
                props: { provider: kind, declared: false },
            });
            g.addEdge("DERIVED_FROM", id, uses);
            g.addEdge("DECLARES", s.id, id, { key: name });
            return id;
        }
        const script = exec.to;
        const scalar = g.out(script, "DERIVED_FROM")[0].to;
        // The id Phase 2 gives it (semantics.ts commandOutput).
        const id = g.addNode({
            id: nodeId("CallOutput", LANGUAGE, scalar, `${s.id}/out/${lower}`),
            layer: "semantic",
            language: LANGUAGE,
            type: "CallOutput",
            file: g.node(scalar).file,
            loc: loc(scalar),
            name,
            props: { provider: "command", opaque: true },
        });
        g.addEdge("DERIVED_FROM", id, scalar);
        g.addEdge("DECLARES", s.id, id, { key: name });
        return id;
    }
}

/** The versions of `name` visible at step `index`: the latest, back to the first that surely overwrote the others;
 * every earlier one for a reader that may run after a step failed or was skipped (`always`, Q10: that step's write
 * may be missing). */
function reaching(es: Entry[], index: number, name: string, always = false): Entry[] {
    const out: Entry[] = [];
    for (let i = es.length - 1; i >= 0; i--) {
        const e = es[i];
        if (e.name !== name || e.index >= index) continue;
        out.unshift(e);
        if (e.kills && !always) break;
    }
    return out;
}

function push<T>(m: Map<string, T[]>, k: string, x: T) {
    const a = m.get(k);
    if (a) a.push(x);
    else m.set(k, [x]);
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Paths of action inputs (Phase 7).
/** The file resource name of the files under `dir` (a file set: an artifact's, a cache's, a download destination). */
const treeName = (dir: string) => (dir === "." ? "**" : `${dir}/**`);
const under = (name: string, dir: string) => dir === "." || name === dir || name.startsWith(`${dir}/`);
const rel = (name: string, dir: string) => (dir === "." ? name : name === dir ? "." : name.slice(dir.length + 1));
/** The least common ancestor directory of relative paths (UA2). */
function lca(dirs: string[]) {
    const parts = dirs.map((d) => (d === "." ? [] : d.split("/")));
    const out: string[] = [];
    for (let i = 0; i < parts[0].length && parts.every((p) => p[i] === parts[0][i]); i++) out.push(parts[0][i]);
    return out.join("/") || ".";
}
/**
 * A path an action input names: relative to the workspace, the action's working directory (R9: upload UA1, download
 * DA1 / DW6, cache CA9, checkout CO1); `~` the home directory (DA1, CA9); `${{ runner.temp }}` / `${{ github.workspace }}`
 * with a static rest; absolute. Other `${{ }}` text, and paths leaving their base, are not static. A glob names every
 * file under the static directories before its first glob character.
 */
function actionPath(raw: string | null): PathRef {
    let t = raw?.trim() || ".";
    let base: PathRef["base"] = "workspace";
    const m = /^\$\{\{\s*(runner\.temp|github\.workspace)\s*\}\}(\/.*)?$/.exec(t);
    if (m) [base, t] = [m[1] === "runner.temp" ? "runner-temp" : "workspace", m[2]?.slice(1) || "."];
    else if (/^~(\/|$)/.test(t)) [base, t] = ["home", t.slice(2) || "."];
    else if (t.startsWith("/")) base = "absolute";
    if (t.includes("${{")) return { base: "unknown", text: null, reason: "path not static" };
    const glob = t.search(/[*?[{]/);
    if (glob >= 0) t = t.slice(0, glob).replace(/[^/]*$/, "") || ".";
    const text = posix.normalize(t).replace(/(.)\/$/, "$1");
    if (base !== "absolute" && (text === ".." || text.startsWith("../")))
        return { base: "unknown", text: null, reason: `path leaves the ${base} directory` };
    return { base, text };
}
/** The lines of a multi-line path input (UA1, CA9), without `!` exclusions (they do not move the root, UA2). */
const pathLines = (raw: string | null) =>
    (raw ?? "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("!"))
        .map(actionPath);
/** A boolean input as @actions/core getBooleanInput reads it (trimmed; true / True / TRUE; other text fails the step),
 * the reading of upload-artifact (UA8), download-artifact (DA3) and dawidd6 (DW5, DW6) at the modelled versions. */
/** Whether some text matches both names or keys, each `${{ }}` part standing for any text (B2, I1). Two patterns of
 * literal text and wildcards share a text iff their literal heads are prefix-compatible and their tails
 * suffix-compatible, when both have a wildcard; one static: it matches the other. */
export function compatible(a: string, b: string): boolean {
    const parts = (x: string) => x.split(/\$\{\{[\s\S]*?\}\}/);
    const [pa, pb] = [parts(a), parts(b)];
    if (pa.length === 1 || pb.length === 1) {
        const [text, pat] = pa.length === 1 ? [a, pb] : [b, pa];
        if (pat.length === 1) return a === b;
        return new RegExp(`^${pat.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*")}$`).test(text);
    }
    const [h1, h2, t1, t2] = [pa[0], pb[0], pa.at(-1)!, pb.at(-1)!];
    return (h1.startsWith(h2) || h2.startsWith(h1)) && (t1.endsWith(t2) || t2.endsWith(t1));
}
const isTrue = (x: string | null) => x !== null && ["true", "True", "TRUE"].includes(x.trim());
const isHidden = (path: string) => path.split("/").some((x) => x.startsWith(".") && x !== "." && x !== "..");
const treePath = (p: PathRef): PathRef => (p.base === "unknown" ? p : { base: p.base, text: p.text, tree: true });
/** CA12 (dependency-caching.md, cache access for low-trust workflow triggers): events whose runs resolve to the default
 * branch but may not create or overwrite caches there (read-only access; a save fails as a warning). pull_request runs
 * use the merge ref (unaffected); push, workflow_dispatch, repository_dispatch, delete, registry_package, page_build
 * and schedule may write. */
const DEFAULT_BRANCH_EVENTS = new Set([
    "pull_request_target",
    "issue_comment",
    "issues",
    "workflow_run",
    "discussion",
    "discussion_comment",
    "fork",
    "gollum",
    "label",
    "milestone",
    "project",
    "project_card",
    "project_column",
    "public",
    "status",
    "watch",
    "check_run",
    "check_suite",
    "deployment",
    "deployment_status",
    "branch_protection_rule",
]);
