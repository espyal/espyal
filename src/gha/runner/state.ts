// The runner layer (Phase 5): what GitHub's runner does with the files and environment programs use, from the
// operations and reads the frontends report (interface.ts). Runner-managed state becomes RunnerResource nodes (layer
// "state"), each state after a write a ResourceVersion: DECLARES (resource -> version), PRECEDES (version order), WRITES
// (operation -> version), READS (reader -> version), and FLOWS_TO from the written values (via RECORD) and to the reads
// that see the version (via STATE). Step outputs go into the step's CallOutput {provider: "command"}. Every rule cites
// the research notes (phase5-runner-semantics.md, question Qn) at actions/runner b48fb9722f7a73c5ccdc6701d795c34c4158d81f
// and says whether the docs state it (documented) or only the runner code shows it (implementation).
// Nothing here knows a frontend language: it reads the GitHub Actions graph and the interface data.
import type { Graph, Loc } from "../../graph.js";
import { nodeId, type EdgeRow, type Rel } from "../../schema.js";
import { YamlView } from "../../yaml/view.js";
import type { FlowKind } from "../dataflow.js";
import type { EnvRead, ResourceOperation, Segment } from "./interface.js";

const LANGUAGE = "github-actions";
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
 * is the lines up to one equal to DELIM; with a dynamic delimiter, up to the next static line (which may close it).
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
            let j = i + 1;
            while (
                j < ls.length &&
                !(
                    isStatic(ls[j].segs) &&
                    (delimiter === null ? ls[j].segs.length > 0 : textOf(ls[j].segs) === delimiter)
                )
            )
                j++;
            const found = j < ls.length;
            out.push({
                name,
                value: join(ls.slice(i + 1, j)),
                format: "heredoc",
                delimiter: delimiter ?? undefined,
                known: delimiter !== null && found,
                // A dynamic delimiter, or a static one no static line closes: only dynamic text may end it (else the
                // runner fails the step, Q1 "Matching delimiter not found").
                possible: delimiter === null || !found ? true : undefined,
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
        more: { base?: string; reason?: string; basis?: string } = {}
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
                          ? g.out(stepId, "EXECUTES").length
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
    files();
    artifacts();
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
                if (g.props(e.to).provider === (g.out(stepId, "EXECUTES").length ? "command" : "callee"))
                    setProps(e.to, { unknownWriters: true });
    }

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
    function read(r: EnvRead & { index: number; st: StepInfo | null; owner?: string; bound: string[] }) {
        const owner = r.st?.owner ?? r.owner!;
        // Q3 (implementation: StepsRunner.cs 108-129): the reading step's own env: beats GITHUB_ENV.
        if (r.st?.env.has(r.name)) return;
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
    function files() {
        const own = new Map<string, ResourceOperation[]>();
        for (const o of ops)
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
            for (const [n, { op, chain, cond, at, always }] of events.entries()) {
                const { base, text, reason } = op.path;
                const name = base === "unknown" ? null : text;
                const key = `${op.node}\0${chain.join(",")}`;
                const res = resource("file", job, name, key, { base, reason });
                const certainty = op.conditional ? "possible" : cond ? "conditional" : "definite";
                const weak = (xs: Live[], x: Live) => (xs.length > 1 || x.n < wild ? "possible" : x.certainty);
                if (op.kind === "read") {
                    const seen: Live[] =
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
                    for (const x of seen) {
                        g.addEdge("READS", op.node, x.id, { key: name ?? undefined, props: { access: op.node } });
                        if (op.flows !== false)
                            flow(x.id, op.node, {
                                kind: "value",
                                certainty: weak(seen, x),
                                via: "FILE",
                                channel: "file",
                                ...tag("enter", chain),
                            });
                    }
                    continue;
                }
                // Known content: the text's structure (the frontend leaves an opaque command's output undefined).
                const v = version(res, op, "", { name, known: op.content !== undefined }, { certainty }, chain);
                const append = op.kind === "append";
                flow(op.value ?? op.node, v, {
                    kind: append ? "interpolate" : "value",
                    certainty,
                    via: "FILE",
                    channel: "file",
                    ...tag("exit", chain),
                });
                g.addEdge("WRITES", op.node, v, { key: name ?? undefined, props: { kind: op.kind, channel: "file" } });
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
        const { base, text } = op.path;
        const id = nodeId("ResourceVersion", LANGUAGE, res, "initial");
        if (g.nodes.has(id)) return id;
        let snapshot: string | null = null;
        if (base === "workspace" && paths.has(text!)) {
            snapshot = nodeId("File", text!);
            const repo = nodeId("Repository", "repository");
            if (!g.nodes.has(snapshot)) {
                g.addNode({ id: snapshot, layer: "repository", language: null, type: "File", file: text, name: text });
                if (g.nodes.has(repo)) g.addEdge("CONTAINS", repo, snapshot, { idx: g.out(repo, "CONTAINS").length });
            }
        }
        g.addNode({
            id,
            layer: "state",
            language: LANGUAGE,
            type: "ResourceVersion",
            file: null,
            name: text,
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
                reason:
                    base === "workspace"
                        ? snapshot
                            ? undefined
                            : "not in the repository: absent at job start unless created outside the analysed steps"
                        : base === "runner-temp"
                          ? "RUNNER_TEMP is emptied at the start of each job (Q9): the file does not exist yet"
                          : "outside the workspace: the runner image's file (content not modelled)",
            },
        });
        g.addEdge("DECLARES", res, id, { key: text ?? undefined });
        resources.get(res)!.unshift(id);
        return id;
    }

    /**
     * Artifacts and caches (Q13; documented actions, `basis: "documented-action"`): actions/upload-artifact and
     * download-artifact (ART https://docs.github.com/en/actions/concepts/workflows-and-actions/workflow-artifacts, ART-HOW
     * https://docs.github.com/en/actions/how-tos/writing-workflows/choosing-what-your-workflow-does/storing-and-sharing-data-from-a-workflow:
     * shared with other jobs of the same workflow run, which wait for the uploading job with `needs`), actions/cache,
     * cache/save and cache/restore (CACHE https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching:
     * restored by key in later jobs and runs of the branch or the default branch). Identity and access only: WRITES / READS, no content flow (future work). The
     * name / key is the static `with:` text, else the resource is symbolic. Omitted artifact names are not given the
     * action's default (not in the research notes): symbolic. Artifacts are scoped by the Workflow node, so a reusable
     * workflow's jobs and their caller's do not share them (not modelled); a composite action's use counts at each
     * calling job step (one level, as env).
     */
    function artifacts() {
        const ACTIONS: [string, "artifact" | "cache", "write" | "read" | "both"][] = [
            ["actions/upload-artifact@", "artifact", "write"],
            ["actions/download-artifact@", "artifact", "read"],
            ["actions/cache@", "cache", "both"],
            ["actions/cache/save@", "cache", "write"],
            ["actions/cache/restore@", "cache", "read"],
        ];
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
            job: string | null;
            site?: string;
            index: number; // its job step's (for a composite action's step: the calling step's)
            cond: boolean;
            kind: string;
            access: string;
            name: string | null;
            declared: Record<string, unknown>;
            otherRun: boolean; // a download with `run-id`: another workflow run's artifacts (ART-HOW)
        };
        const uses: Use[] = [];
        for (const st of steps.values()) {
            const ref = g
                .out(st.id, "CALLS_ACTION")
                .map((e) => g.node(e.to))
                .find((t) => t.type === "ExternalReference")
                ?.name?.toLowerCase();
            const hit = ref && ACTIONS.find(([prefix]) => ref.startsWith(prefix));
            if (!hit) continue;
            const yaml = g.out(st.id, "DERIVED_FROM")[0].to;
            const arg = (k: string) => {
                const x = v.get(v.get(yaml, "with")?.value ?? null, k)?.value ?? null;
                return x && v.isScalar(x) ? v.str(x) : null;
            };
            const raw = arg(hit[1] === "artifact" ? "name" : "key");
            const name = raw !== null && !raw.includes("${{") ? raw : null;
            // Where it runs: its job, or each job step calling its composite action.
            const at =
                g.node(st.owner).type === "Job"
                    ? [{ job: st.owner, site: undefined }]
                    : (callers.get(st.owner) ?? [])
                          .filter((s) => g.node(s.owner).type === "Job")
                          .map((s) => ({ job: s.owner, site: s.id }));
            const declared = {
                path: arg("path") ?? undefined,
                "retention-days": arg("retention-days") ?? undefined,
                "restore-keys": arg("restore-keys") ?? undefined,
                basis: "documented-action",
            };
            for (const { job, site } of hit[1] === "cache" ? [{ job: null, site: undefined }] : at) {
                const call = site ? steps.get(site)! : undefined;
                uses.push({
                    st,
                    job,
                    site,
                    index: call?.index ?? st.index,
                    cond: st.cond || !!call?.cond,
                    kind: hit[1],
                    access: hit[2],
                    name,
                    declared,
                    otherRun: !!arg("run-id"),
                });
            }
        }
        const repo = nodeId("Repository", "repository");
        const workflow = (job: string) => incoming(job, "HAS_JOB")[0]?.from ?? job;
        const written: { u: Use; v: string; res: string }[] = [];
        for (const u of uses) {
            if (u.access === "read") continue;
            const op: ResourceOperation = {
                node: u.st.id,
                kind: "write",
                path: { base: "unknown", text: null },
                context: { step: u.st.id, job: u.job },
                order: 0,
                conditional: false,
                site: u.site,
            };
            const scope = u.kind === "cache" ? repo : workflow(u.job!);
            const res = resource(u.kind, scope, u.name, `${u.st.id}\0${u.site ?? ""}`, { basis: "documented-action" });
            const save = u.access === "both";
            const id = version(
                res,
                op,
                "",
                { name: u.name, known: false },
                {
                    ...u.declared,
                    // actions/cache saves in its post-job step, on a cache miss, when the job succeeds (CACHE).
                    certainty: save ? "possible" : u.cond ? "conditional" : "definite",
                    reason: save ? "saved after the job on a cache miss, when the job succeeds" : undefined,
                    lifecycle: u.kind === "cache" ? "repository-branch" : "run",
                }
            );
            g.addEdge("WRITES", u.st.id, id, { key: u.name ?? undefined, props: { kind: "write", channel: u.kind } });
            written.push({ u, v: id, res });
        }
        for (const u of uses) {
            if (u.access === "write") continue;
            for (const w of written) {
                if (w.u.kind !== u.kind || (u.name !== null && w.u.name !== u.name)) continue;
                let certainty = "possible";
                let reason = "cache scope depends on branch and key matching";
                if (u.kind === "cache") {
                    if (u.name === null) continue;
                } else if (u.otherRun) {
                    // ART-HOW: "from a different workflow or workflow run, you need to supply a token and run
                    // identifier": an artifact of the same name uploaded by any run of any workflow.
                    reason = "downloaded from another workflow run (run-id): any run that uploads this name";
                } else {
                    if (workflow(w.u.job!) !== workflow(u.job!)) continue;
                    const same = w.u.job === u.job;
                    // ART-HOW: a job waits for the uploading job through `needs`; an upload not yet done is unseen.
                    // In job step order (inside one invocation of a composite action: inner step order).
                    const first =
                        w.u.index < u.index ||
                        (w.u.index === u.index &&
                            w.u.site === u.site &&
                            w.u.st.owner === u.st.owner &&
                            w.u.st.index < u.st.index);
                    if (same ? !first : needed(w.u.job!).has(u.job!)) continue;
                    const ordered = same || needed(u.job!).has(w.u.job!);
                    if (ordered && u.name !== null) certainty = String(g.props(w.v).certainty);
                    reason =
                        u.name === null
                            ? "no static name: any artifact of the run"
                            : ordered
                              ? ""
                              : "the downloading job does not need the uploading job: it may run first";
                }
                g.addEdge("READS", u.st.id, w.v, {
                    key: w.u.name ?? undefined,
                    props: { access: u.st.id, channel: u.kind, certainty, reason: reason || undefined, site: u.site },
                });
            }
        }
    }

    /** The output `name` of a run step: the CallOutput Phase 2 created for a reference, else a new one. For a step that
     * calls a JavaScript action (Phase 6), its site CallOutput {provider: callee} (bind(): a declared output, or one
     * semantics.ts made for a reference to an undeclared one), else a new one in that id scheme (J4: undeclared outputs
     * are readable, FileCommandManager.cs 328-351). */
    function commandOutput(s: StepInfo, name: string) {
        const lower = name.toLowerCase();
        const [exec] = g.out(s.id, "EXECUTES");
        const provider = exec ? "command" : "callee";
        const known = g
            .out(s.id, "DECLARES")
            .find((e) => g.props(e.to).provider === provider && g.node(e.to).name?.toLowerCase() === lower);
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
                props: { provider, declared: false },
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
