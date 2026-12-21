// LadybugDB storage (the embedded openCypher database TaintWire uses), with one Node table and Node -> Node
// relationship tables (see schema.ts). Loading uses COPY from batched UNWIND parameters, as TaintWire does.
import { existsSync, rmSync } from "node:fs";
import lbug from "@ladybugdb/core";
import { ACTION_MODELS } from "./actions/registry.js";
import { SHELL_PARSER } from "./bash/version.js";
import { JS_PARSER } from "./javascript/version.js";
import type { Graph } from "./graph.js";
import { META, NODE, NODE_COLUMNS, REL_COLUMNS, RELATIONS, SCHEMA_VERSION, SOURCE } from "./schema.js";
import type { Source } from "./generate.js";

const BATCH_SIZE = 5000;
// Ladybug's default 8 TiB mmap reservation is only released on GC (see TaintWire's index.ts); 1 TiB is plenty.
const MAX_DB_SIZE = 2 ** 40;
const BUFFER_POOL = 1024 * 2 ** 20;

export class GraphDb {
    private constructor(
        private readonly db: lbug.Database,
        private readonly conn: lbug.Connection
    ) {}

    /** Open an existing database read-only. */
    static async open(path: string): Promise<GraphDb> {
        if (!existsSync(path)) throw new Error(`espyal: no graph database at ${path}`);
        const db = new lbug.Database(path, BUFFER_POOL, true, true, MAX_DB_SIZE);
        const out = new GraphDb(db, new lbug.Connection(db, 2));
        // Refuse a database of another schema version before any other query relies on its tables.
        let version: unknown = null;
        try {
            [{ v: version } = { v: null }] = await out.query(
                `MATCH (m:${META} {key: 'schemaVersion'}) RETURN m.value AS v`
            );
        } catch {
            version = null; // not an Espyal database, or no Meta table
        }
        if (String(version) !== String(SCHEMA_VERSION)) {
            await out.close();
            throw new Error(
                `espyal: ${path} has graph schema version ${version ?? "1 or 2 (not recorded)"}; this espyal reads version ${SCHEMA_VERSION}. Regenerate it with \`espyal graph generate\``
            );
        }
        return out;
    }

    /** Create a new database at `path` and load the graph, its sources and run metadata into it. */
    static async write(
        path: string,
        g: Graph,
        sources: Source[],
        meta: Record<string, string | number>,
        force = false
    ): Promise<void> {
        if (existsSync(path)) {
            if (!force) throw new Error(`espyal: refusing to overwrite existing ${path} (use --force)`);
            rmSync(path, { force: true });
            rmSync(`${path}.wal`, { force: true });
        }
        const db = new lbug.Database(path, BUFFER_POOL, true, false, MAX_DB_SIZE);
        const out = new GraphDb(db, new lbug.Connection(db, 2));
        try {
            // One checkpoint at the end; checkpointing after every COPY made TaintWire's save() ~4x slower.
            await out.query("CALL auto_checkpoint=false");
            const cols = (c: object) =>
                Object.entries(c)
                    .map(([k, t]) => `${k} ${t}`)
                    .join(", ");
            await out.query(`CREATE NODE TABLE ${NODE}(${cols(NODE_COLUMNS)})`);
            await out.query(`CREATE NODE TABLE ${SOURCE}(path STRING PRIMARY KEY, code STRING)`);
            await out.query(`CREATE NODE TABLE ${META}(key STRING PRIMARY KEY, value STRING)`);
            for (const rel of RELATIONS)
                await out.query(`CREATE REL TABLE ${rel}(FROM ${NODE} TO ${NODE}, ${cols(REL_COLUMNS)})`);
            const ret = (c: object) =>
                Object.keys(c)
                    .map((k) => `r.${k}`)
                    .join(", ");
            await out.batched(`COPY ${NODE} FROM (UNWIND $rows AS r RETURN ${ret(NODE_COLUMNS)})`, [
                ...g.nodes.values(),
            ]);
            await out.batched(`COPY ${SOURCE} FROM (UNWIND $rows AS r RETURN r.path, r.text)`, sources);
            await out.batched(
                `COPY ${META} FROM (UNWIND $rows AS r RETURN r.key, r.value)`,
                Object.entries({
                    ...meta,
                    schemaVersion: SCHEMA_VERSION,
                    shellParser: SHELL_PARSER,
                    jsParser: JS_PARSER,
                    actionModels: ACTION_MODELS,
                }).map(([key, value]) => ({
                    key,
                    value: String(value),
                }))
            );
            for (const rel of RELATIONS) {
                const rows = g.edges.filter((e) => e.rel === rel);
                await out.batched(
                    `COPY ${rel} FROM (UNWIND $rows AS r RETURN r.from, r.to, ${ret(REL_COLUMNS)})`,
                    rows
                );
            }
            await out.query("CHECKPOINT");
        } finally {
            await out.close();
        }
    }

    /** Run an openCypher query; returns the last statement's rows. */
    async query(cypher: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
        const res = params
            ? await this.conn.execute(await this.conn.prepare(cypher), params as never)
            : await this.conn.query(cypher);
        const all = (Array.isArray(res) ? res : [res]) as lbug.QueryResult[];
        try {
            return await all[all.length - 1].getAll();
        } finally {
            for (const r of all) r.close();
        }
    }

    async close() {
        await this.conn.close();
        await this.db.close();
    }

    private async batched(cypher: string, rows: object[]) {
        if (!rows.length) return;
        const stmt = await this.conn.prepare(cypher);
        for (let i = 0; i < rows.length; i += BATCH_SIZE) {
            const r = await this.conn.execute(stmt, { rows: rows.slice(i, i + BATCH_SIZE) } as never);
            for (const x of Array.isArray(r) ? r : [r]) x.close();
        }
    }
}
