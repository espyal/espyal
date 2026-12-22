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

    private static async connect(db: lbug.Database): Promise<GraphDb> {
        const out = new GraphDb(db, new lbug.Connection(db, 2));
        // Statements are kept (see prepare). Under the default scope (BOTH) a kept statement also holds its last run's
        // buffer-pool memory until it is collected, which fills the pool on large graphs; NONE keeps only the compiled
        // form, so memory is released when each run ends.
        await out.query("CALL enable_cached_prepared_statement='NONE'");
        return out;
    }

    /** Open an existing database read-only. */
    static async open(path: string): Promise<GraphDb> {
        if (!existsSync(path)) throw new Error(`espyal: no graph database at ${path}`);
        const out = await GraphDb.connect(new lbug.Database(path, BUFFER_POOL, true, true, MAX_DB_SIZE));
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
        const out = await GraphDb.connect(new lbug.Database(path, BUFFER_POOL, true, false, MAX_DB_SIZE));
        try {
            await out.load(g, sources, meta);
        } finally {
            await out.close();
        }
    }

    /** A database in memory holding the graph (`espyal scan` without `--db`): nothing is written to disk. Writable, as
     * LadybugDB has no read-only in-memory mode; query packs run only read-only Cypher (checked when they load). */
    static async memory(g: Graph, sources: Source[], meta: Record<string, string | number>): Promise<GraphDb> {
        const out = await GraphDb.connect(new lbug.Database(":memory:", BUFFER_POOL, true, false, MAX_DB_SIZE));
        try {
            await out.load(g, sources, meta);
        } catch (e) {
            await out.close();
            throw e;
        }
        return out;
    }

    private async load(g: Graph, sources: Source[], meta: Record<string, string | number>) {
        // One checkpoint at the end; checkpointing after every COPY made TaintWire's save() ~4x slower.
        await this.query("CALL auto_checkpoint=false");
        const cols = (c: object) =>
            Object.entries(c)
                .map(([k, t]) => `${k} ${t}`)
                .join(", ");
        await this.query(`CREATE NODE TABLE ${NODE}(${cols(NODE_COLUMNS)})`);
        await this.query(`CREATE NODE TABLE ${SOURCE}(path STRING PRIMARY KEY, code STRING)`);
        await this.query(`CREATE NODE TABLE ${META}(key STRING PRIMARY KEY, value STRING)`);
        for (const rel of RELATIONS)
            await this.query(`CREATE REL TABLE ${rel}(FROM ${NODE} TO ${NODE}, ${cols(REL_COLUMNS)})`);
        const ret = (c: object) =>
            Object.keys(c)
                .map((k) => `r.${k}`)
                .join(", ");
        await this.batched(`COPY ${NODE} FROM (UNWIND $rows AS r RETURN ${ret(NODE_COLUMNS)})`, [...g.nodes.values()]);
        await this.batched(`COPY ${SOURCE} FROM (UNWIND $rows AS r RETURN r.path, r.text)`, sources);
        await this.batched(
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
            await this.batched(`COPY ${rel} FROM (UNWIND $rows AS r RETURN r.from, r.to, ${ret(REL_COLUMNS)})`, rows);
        }
        await this.query("CHECKPOINT");
    }

    /** Run one openCypher statement; returns its rows. */
    async query(cypher: string, params?: Record<string, unknown>): Promise<Record<string, unknown>[]> {
        const res = await this.conn.execute(await this.prepare(cypher), (params ?? {}) as never);
        const all = (Array.isArray(res) ? res : [res]) as lbug.QueryResult[];
        try {
            return await all[all.length - 1].getAll();
        } finally {
            for (const r of all) r.close();
        }
    }

    /** Compile `cypher` without running it: the error message, or null when it compiles. */
    async check(cypher: string): Promise<string | null> {
        try {
            const stmt = await this.prepare(cypher);
            return stmt.isSuccess() ? null : stmt.getErrorMessage();
        } catch (e) {
            return (e as Error).message;
        }
    }

    // Compiling costs more than running on small graphs: rule packs check ~115 texts, then run them per sink and
    // per interceptor, so each text is compiled once per connection. Statements die with it (cleared on close).
    private statements = new Map<string, Promise<lbug.PreparedStatement>>();
    private prepare(cypher: string): Promise<lbug.PreparedStatement> {
        let s = this.statements.get(cypher);
        if (!s) this.statements.set(cypher, (s = this.conn.prepare(cypher)));
        return s;
    }

    async close() {
        this.statements.clear();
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
