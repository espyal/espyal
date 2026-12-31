// What the CLI's graph subcommands do, over a saved database. Each returns data; cli.ts prints it.
import { statSync } from "node:fs";
import { META, NODE, NODE_COLUMNS, REL_COLUMNS, RELATIONS } from "./schema.js";
import type { GraphDb } from "./store.js";

const NODE_RET = Object.keys(NODE_COLUMNS)
    .map((c) => `n.${c} AS ${c}`)
    .join(", ");
// References whose target says whether they resolved: alias -> anchor, uses -> action/workflow, needs -> job.
// (Expression references, which also use REFERS_TO, are counted by resolution in `expressions`.)
const REFERENCE_RELS = ["REFERS_TO", "CALLS_ACTION", "CALLS_WORKFLOW", "DEPENDS_ON"];
const EXPR = "github-actions-expression";

export async function stats(db: GraphDb, dbPath: string) {
    const meta = Object.fromEntries(
        (await db.query(`MATCH (m:${META}) RETURN m.key AS k, m.value AS v`)).map((r) => [r.k, r.v])
    );
    const count = async (q: string, p?: Record<string, unknown>) => Number((await db.query(q, p))[0].n);
    const relationships: Record<string, number> = {};
    for (const rel of RELATIONS) relationships[rel] = await count(`MATCH ()-[e:${rel}]->() RETURN count(e) AS n`);
    const references: Record<string, { resolved: number; external: number; unresolved: number }> = {};
    for (const rel of REFERENCE_RELS) {
        const from = rel === "REFERS_TO" ? `(:${NODE} {language: 'yaml'})` : "()";
        const rows = await db.query(`MATCH ${from}-[:${rel}]->(t:${NODE}) RETURN t.type AS t, count(*) AS n`);
        const by = (t: string) => Number(rows.find((r) => r.t === t)?.n ?? 0);
        const total = rows.reduce((a, r) => a + Number(r.n), 0);
        references[rel] = {
            resolved: total - by("ExternalReference") - by("UnresolvedReference"),
            external: by("ExternalReference"),
            unresolved: by("UnresolvedReference"),
        };
    }
    // One reference occurrence per expression AST node with REFERS_TO edges; all of its edges share one resolution.
    const resolutions = await db.query(
        `MATCH (r:${NODE} {language: '${EXPR}'})-[e:REFERS_TO]->() WITH r, min(e.props) AS p RETURN p`
    );
    const byResolution: Record<string, number> = {};
    for (const r of resolutions) {
        const k = JSON.parse(r.p as string).resolution as string;
        byResolution[k] = (byResolution[k] ?? 0) + 1;
    }
    // Invocation-specific bindings: BINDS_INPUT / BINDS_OUTPUT edges, and the distinct sites they belong to.
    const bindings = await db.query(
        `MATCH ()-[e]->() WHERE label(e) IN ['BINDS_INPUT', 'BINDS_OUTPUT'] RETURN label(e) AS rel, e.props AS p`
    );
    const expressions = {
        expressions: await count(
            `MATCH (n:${NODE} {language: 'github-actions', type: 'Expression'}) RETURN count(n) AS n`
        ),
        astNodes: await count(`MATCH (n:${NODE} {layer: 'ast', language: '${EXPR}'}) RETURN count(n) AS n`),
        diagnostics: await count(`MATCH (n:${NODE} {layer: 'diagnostic', language: '${EXPR}'}) RETURN count(n) AS n`),
        references: Object.values(byResolution).reduce((a, b) => a + b, 0),
        byResolution,
        bindings: {
            inputs: bindings.filter((r) => r.rel === "BINDS_INPUT").length,
            outputs: bindings.filter((r) => r.rel === "BINDS_OUTPUT").length,
            sites: new Set(bindings.map((r) => JSON.parse(r.p as string).site)).size,
        },
    };
    // External action invocations by resolution (Phase 7): summarised (per model) or opaque.
    const calls = await db.query(
        `MATCH ()-[e:CALLS_ACTION]->(:${NODE} {type: 'ExternalReference'}) RETURN e.props AS p`
    );
    const actions = { summary: 0, opaque: 0, unsupported: 0, byModel: {} as Record<string, number> };
    for (const r of calls) {
        const p = JSON.parse((r.p as string) ?? "{}");
        if (p.resolution === "summary") {
            actions.summary++;
            const m = String(p.model);
            actions.byModel[m] = (actions.byModel[m] ?? 0) + 1;
        } else actions.opaque++;
        if (p.reason) actions.unsupported++;
    }
    const models = await db.query(`MATCH (n:${NODE} {type: 'ActionModel'}) RETURN n.id AS id, n.name AS name`);
    actions.byModel = Object.fromEntries(
        Object.entries(actions.byModel)
            .map(([id, n]) => [String(models.find((m) => m.id === id)?.name ?? id), n] as const)
            .sort(([a], [b]) => (a < b ? -1 : 1))
    );
    // Data flow: FLOWS_TO by kind, certainty, invocation role, channel, provenance and source (native / summary).
    const flowRows = await db.query(`MATCH ()-[e:FLOWS_TO]->() RETURN e.props AS p`);
    const tally = (k: string) => {
        const out: Record<string, number> = {};
        for (const r of flowRows) {
            const v = String(JSON.parse(r.p as string)[k] ?? "-");
            out[v] = (out[v] ?? 0) + 1;
        }
        return Object.fromEntries(Object.entries(out).sort());
    };
    const flows = {
        flows: flowRows.length,
        byKind: tally("kind"),
        byCertainty: tally("certainty"),
        byCall: tally("call"),
        byChannel: tally("channel"),
        byVia: tally("via"),
        byCrosses: tally("crosses"),
        bySource: tally("source"),
    };
    const by = (rows: Record<string, unknown>[], k: string) => {
        const out: Record<string, number> = {};
        for (const r of rows) {
            const v = JSON.parse((r.p as string) ?? "{}")[k];
            if (v !== undefined) out[String(v)] = (out[String(v)] ?? 0) + 1;
        }
        return Object.fromEntries(Object.entries(out).sort());
    };
    // Shell: inline scripts by effective-shell support, shell files, and what was parsed (an owner CONTAINS a bash root).
    const owners = await db.query(
        `MATCH (n:${NODE}) WHERE (n.type = 'Script' AND n.layer = 'semantic') OR (n.type = 'File' AND n.layer = 'repository' AND n.language = 'bash') RETURN n.id AS id, n.type AS t, n.props AS p`
    );
    const parsed = new Set(
        (
            await db.query(
                `MATCH (o:${NODE})-[:CONTAINS]->(:${NODE} {layer: 'ast', language: 'bash', type: 'File'}) RETURN o.id AS id`
            )
        ).map((r) => r.id)
    );
    const ownerStats = (t: string) => {
        const rows = owners.filter((r) => r.t === t).map((r) => ({ id: r.id, p: JSON.parse((r.p as string) ?? "{}") }));
        return {
            parsed: rows.filter((r) => parsed.has(r.id)).length,
            parseErrors: rows.filter((r) => r.p.parseError !== undefined).length,
            unsupported: rows.filter((r) =>
                t === "Script" ? r.p.support === "unsupported" : r.p.dialect === undefined
            ).length,
            ambiguous: rows.filter((r) => r.p.support === "ambiguous").length,
        };
    };
    const shell = {
        inline: ownerStats("Script"),
        files: ownerStats("File"),
        astNodes: await count(`MATCH (n:${NODE} {layer: 'ast', language: 'bash'}) RETURN count(n) AS n`),
        interpolations: await count(`MATCH (n:${NODE} {type: 'Interpolation'}) RETURN count(n) AS n`),
    };
    // Commands whose work a configuration file defines: what they resolve to, by model and certainty.
    const resolved = await db.query(
        `MATCH (c:${NODE})-[e:RESOLVES_TO]->(t:${NODE}) RETURN c.id AS id, e.props AS p, t.type AS t, t.props AS tp`
    );
    const open = (r: Record<string, unknown>) => r.t === "UnresolvedReference";
    const commands = {
        configured: new Set(resolved.map((r) => r.id)).size,
        targets: resolved.filter((r) => !open(r)).length,
        byResolution: by(
            resolved.filter((r) => !open(r)),
            "resolution"
        ),
        unresolved: by(
            resolved.filter(open).map((r) => ({ p: r.tp })),
            "reason"
        ),
        byModel: by(resolved, "model"),
        limited: await count(
            `MATCH (n:${NODE} {layer: 'diagnostic', name: 'COMMAND_ANALYSIS_LIMIT'}) RETURN count(n) AS n`
        ),
    };
    // JavaScript (Phase 6): files with an AST (File CONTAINS Program), too large to parse, with syntax errors.
    const jsFiles = await db.query(
        `MATCH (n:${NODE} {layer: 'repository', type: 'File', language: 'javascript'}) RETURN n.props AS p`
    );
    const javascript = {
        files: jsFiles.length,
        parsed: await count(
            `MATCH (:${NODE} {layer: 'repository', type: 'File'})-[:CONTAINS]->(r:${NODE} {layer: 'ast', language: 'javascript', type: 'Program'}) RETURN count(r) AS n`
        ),
        notParsed: jsFiles.filter((r) => JSON.parse((r.p as string) ?? "{}").notParsed !== undefined).length,
        syntaxErrors: await count(
            `MATCH (n:${NODE} {layer: 'diagnostic', language: 'javascript', name: 'JS_SYNTAX'}) RETURN count(DISTINCT n.file) AS n`
        ),
        astNodes: await count(`MATCH (n:${NODE} {layer: 'ast', language: 'javascript'}) RETURN count(n) AS n`),
    };
    // Runner state (Phase 5): resources by kind, versions by content, symbolic / dropped, records by runner file.
    const states = await db.query(`MATCH (n:${NODE} {layer: 'state'}) RETURN n.type AS t, n.props AS p`);
    const records = await db.query(`MATCH ()-[e:WRITES]->() RETURN e.props AS p`);
    const resourceRows = states.filter((r) => r.t === "RunnerResource");
    const versionRows = states.filter((r) => r.t === "ResourceVersion");
    const runner = {
        resources: resourceRows.length,
        byKind: by(resourceRows, "kind"),
        symbolic: by(resourceRows, "symbolic").true ?? 0,
        versions: versionRows.length,
        byContent: by(versionRows, "content"),
        dropped: by(versionRows, "dropped").true ?? 0,
        records: by(
            records.filter((r) => /"channel":"GITHUB_/.test(String(r.p))),
            "channel"
        ),
    };
    return {
        files: await count(`MATCH (n:${NODE} {layer: 'repository', type: 'File'}) RETURN count(n) AS n`),
        documents: await count(`MATCH (n:${NODE} {language: 'yaml', type: 'Document'}) RETURN count(n) AS n`),
        nodes: await count(`MATCH (n:${NODE}) RETURN count(n) AS n`),
        nodesByLanguageAndType: (
            await db.query(
                `MATCH (n:${NODE}) RETURN n.layer AS layer, n.language AS language, n.type AS type, count(*) AS n ORDER BY layer, language, type`
            )
        ).map((r) => ({ layer: r.layer, language: r.language, type: r.type, count: Number(r.n) })),
        relationships,
        references,
        expressions,
        actions,
        flows,
        shell,
        commands,
        javascript,
        runner,
        diagnostics: (
            await db.query(
                `MATCH (n:${NODE} {layer: 'diagnostic'}) RETURN n.language AS language, n.name AS code, count(*) AS n ORDER BY language, code`
            )
        ).map((r) => ({ language: r.language, code: r.code, count: Number(r.n) })),
        generationMs: meta.durationMs === undefined ? null : Number(meta.durationMs),
        databaseBytes: statSync(dbPath).size,
        meta,
    };
}

/** Every RunnerResource with its scope and its versions in PRECEDES order: the step after which each holds, its
 * certainty and content, and the operations that write and read it (with locations). */
export async function resources(db: GraphDb) {
    const props = (p: unknown) => (p ? (JSON.parse(p as string) as Record<string, unknown>) : {});
    const at = (r: Record<string, unknown>, k: string) => ({
        id: r[`${k}Id`] as string,
        type: r[`${k}Type`] as string,
        name: (r[`${k}Name`] as string | null) ?? null,
        file: (r[`${k}File`] as string | null) ?? null,
        line: r[`${k}Line`] === null ? null : Number(r[`${k}Line`]),
    });
    const node = (k: string) =>
        `${k}.id AS ${k}Id, ${k}.type AS ${k}Type, ${k}.name AS ${k}Name, ${k}.file AS ${k}File, ${k}.line AS ${k}Line`;
    const rows = await db.query(
        `MATCH (r:${NODE} {type: 'RunnerResource'}) RETURN r.id AS id, r.name AS name, r.props AS p ORDER BY id`
    );
    const versions = await db.query(
        `MATCH (r:${NODE} {type: 'RunnerResource'})-[:DECLARES]->(v:${NODE}) RETURN r.id AS r, v.id AS id, v.name AS name, v.props AS p`
    );
    const edges = async (rel: string) =>
        db.query(`MATCH (o:${NODE})-[e:${rel}]->(v:${NODE} {type: 'ResourceVersion'}) RETURN v.id AS v, ${node("o")}`);
    const writes = await edges("WRITES");
    const reads = await edges("READS");
    const next = new Map(
        (
            await db.query(
                `MATCH (a:${NODE} {type: 'ResourceVersion'})-[:PRECEDES]->(b:${NODE}) RETURN a.id AS a, b.id AS b`
            )
        ).map((r) => [r.b as string, r.a as string])
    );
    const ids = [
        ...new Set([
            ...rows.map((r) => props(r.p).scope as string),
            ...versions.map((v) => props(v.p).after as string | null).filter((x) => x !== null),
        ]),
    ];
    const named = new Map(
        (
            await db.query(
                `MATCH (n:${NODE}) WHERE n.id IN $ids RETURN n.id AS id, n.type AS type, n.name AS name, n.line AS line, n.props AS p`,
                {
                    ids,
                }
            )
        ).map((n) => [
            n.id as string,
            {
                id: n.id as string,
                type: n.type as string,
                name: (n.name as string | null) ?? null,
                stepId: (props(n.p).id as string | undefined) ?? null,
                line: n.line === null ? null : Number(n.line),
            },
        ])
    );
    // PRECEDES order: each version after the one preceding it (a first version has none), computed once per version.
    const rank = new Map<string, number>();
    for (const v of versions) {
        const chain: string[] = [];
        let x: string | undefined = v.id as string;
        while (x !== undefined && !rank.has(x)) {
            chain.push(x);
            x = next.get(x);
        }
        let k = x === undefined ? -1 : rank.get(x)!;
        for (const y of chain.reverse()) rank.set(y, ++k);
    }
    const list = rows.map((r) => {
        const p = props(r.p);
        const mine = versions.filter((v) => v.r === r.id);
        mine.sort((a, b) => rank.get(a.id as string)! - rank.get(b.id as string)!);
        return {
            id: r.id as string,
            kind: p.kind as string,
            name: (r.name as string | null) ?? null,
            base: (p.base as string | undefined) ?? null,
            symbolic: p.symbolic === true,
            scope: named.get(p.scope as string) ?? {
                id: p.scope as string,
                type: null,
                name: null,
                stepId: null,
                line: null,
            },
            versions: mine.map((v) => {
                const vp = props(v.p);
                return {
                    id: v.id as string,
                    step: vp.after ? (named.get(vp.after as string) ?? null) : null,
                    certainty: vp.certainty as string,
                    content: vp.content as string,
                    dropped: vp.dropped === true,
                    reason: (vp.reason as string | undefined) ?? null,
                    writers: writes.filter((w) => w.v === v.id).map((w) => at(w, "o")),
                    readers: reads.filter((w) => w.v === v.id).map((w) => at(w, "o")),
                };
            }),
        };
    });
    const key = (x: (typeof list)[number]) => [x.kind, x.scope.name ?? "", x.name ?? "", x.id].join("\0");
    return list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** A node with its incoming and outgoing relationships; with no id, the repository and its files. */
export async function inspect(db: GraphDb, id?: string) {
    if (!id) {
        const [repo] = await db.query(
            `MATCH (n:${NODE} {layer: 'repository', type: 'Repository'}) RETURN n.id AS id, n.name AS name`
        );
        const files = await db.query(
            `MATCH (:${NODE} {layer: 'repository', type: 'Repository'})-[e:CONTAINS]->(n:${NODE}) RETURN n.id AS id, n.name AS path ORDER BY e.idx`
        );
        return { repository: repo ?? null, files };
    }
    const [node] = await db.query(`MATCH (n:${NODE} {id: $id}) RETURN ${NODE_RET}`, { id });
    if (!node) return null;
    const relCols = Object.keys(REL_COLUMNS)
        .map((c) => `e.${c} AS ${c}`)
        .join(", ");
    const side = (q: string) =>
        db.query(
            `${q} RETURN label(e) AS rel, m.id AS node, m.type AS type, m.name AS name, ${relCols} ORDER BY rel, idx, node`,
            { id }
        );
    return {
        node: { ...node, props: node.props ? JSON.parse(node.props as string) : null },
        outgoing: await side(`MATCH (n:${NODE} {id: $id})-[e]->(m:${NODE})`),
        incoming: await side(`MATCH (m:${NODE})-[e]->(n:${NODE} {id: $id})`),
        source: await code(db, node),
    };
}

async function code(db: GraphDb, n: Record<string, unknown>) {
    if (n.file === null || n.startOffset === null) return null;
    const [s] = await db.query(`MATCH (s:Source {path: $p}) RETURN s.code AS code`, { p: n.file });
    // Sliced in JS: offsets are UTF-16 units, as in TaintWire's code().
    return s ? (s.code as string).slice(Number(n.startOffset), Number(n.endOffset)) : null;
}

/** Every node and relationship, sorted, so the same repository always exports the same bytes. */
export type Exported = { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };

export async function exportGraph(db: GraphDb): Promise<Exported> {
    const nodes = await db.query(`MATCH (n:${NODE}) RETURN ${NODE_RET} ORDER BY id`);
    const edges: Record<string, unknown>[] = [];
    for (const rel of RELATIONS) {
        const rows = await db.query(
            `MATCH (a:${NODE})-[e:${rel}]->(b:${NODE}) RETURN a.id AS from, b.id AS to, e.key AS key, e.idx AS idx, e.props AS props`
        );
        edges.push(...rows.map((r) => ({ rel, ...r })));
    }
    const k = (e: Record<string, unknown>) => JSON.stringify([e.rel, e.from, e.to, e.key, e.idx, e.props]);
    edges.sort((a, b) => (k(a) < k(b) ? -1 : k(a) > k(b) ? 1 : 0));
    return { nodes: nodes.map((n) => ({ ...n, props: n.props ? JSON.parse(n.props as string) : null })), edges };
}

export function toDot(graph: Exported): string {
    const q = (s: unknown) => JSON.stringify(String(s ?? ""));
    const lines = ["digraph espyal {", "  rankdir=LR;", "  node [shape=box, fontsize=10];"];
    for (const n of graph.nodes) {
        const label = [n.type, n.name ?? n.value]
            .filter((x) => x !== null && x !== undefined)
            .join("\n")
            .slice(0, 80);
        lines.push(
            `  ${q(n.id)} [label=${q(label)}${n.layer === "ast" ? "" : n.layer === "semantic" ? ", style=filled, fillcolor=lightblue" : ", style=dashed"}];`
        );
    }
    for (const e of graph.edges)
        lines.push(`  ${q(e.from)} -> ${q(e.to)} [label=${q(e.key ? `${e.rel} ${e.key}` : e.rel)}];`);
    lines.push("}");
    return lines.join("\n") + "\n";
}
