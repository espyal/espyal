// The downloaded default pack: first download, update, and every failure keeping what is there. No network.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadQueryPack, QueryPackError } from "../src/query/load.js";
import { updateSnapshot } from "../src/query/snapshot.js";
import { SCHEMA_VERSION } from "../src/schema.js";
import { FIXTURES } from "./helpers.js";

let home: string;
let dir: string;
let notes: string[];
let asked: string[];
beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "esq-home-"));
    dir = join(home, ".espyal", "espyal-queries");
    notes = [];
    asked = [];
});
afterEach(() => rmSync(home, { recursive: true }));

/** GitHub with `version` on the main branch; `text` is what version.txt says if the archive differs. */
async function remote(version: string, { schema = SCHEMA_VERSION, text = version, archive = true } = {}) {
    const src = join(home, `src-${version}`);
    const top = join(src, "espyal-queries-main");
    const put = (p: string, s: string) => {
        mkdirSync(dirname(join(top, p)), { recursive: true });
        writeFileSync(join(top, p), s);
    };
    cpSync(`${FIXTURES}query-packs/basic`, top, { recursive: true });
    put("version.txt", `${version}\n`);
    put(
        "package.json",
        JSON.stringify({ name: "espyal-queries", version, espyal: { queryApi: 1, graphSchema: [schema] } })
    );
    put("tests/test/flow/pos-a/x.yml", "a: 1\n");
    const tgz = await new Response(create({ cwd: src, gzip: true }, ["espyal-queries-main"])).arrayBuffer();
    return (async (url: string) => {
        asked.push(url);
        if (url.endsWith("/version.txt")) return new Response(`${text}\n`);
        return archive ? new Response(tgz) : new Response("", { status: 503 });
    }) as typeof fetch;
}
const run = (fetch: typeof globalThis.fetch) => updateSnapshot({ dir, fetch, note: (s) => notes.push(s) });
const installed = () => readFileSync(join(dir, "version.txt"), "utf8").trim();
const offline = (async () => {
    throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
}) as typeof fetch;

describe("the downloaded query pack", () => {
    it("is downloaded on first use, without the pack's tests, and loads", async () => {
        expect(await run(await remote("0.4.1"))).toBe(dir);
        expect(installed()).toBe("0.4.1");
        expect(readdirSync(dir).sort()).toEqual(["lib", "package.json", "rules", "version.txt"]);
        expect(readdirSync(join(home, ".espyal"))).toEqual(["espyal-queries"]); // no temporary directory left
        expect((await loadQueryPack(dir)).manifest.version).toBe("0.4.1");
    });

    it("is replaced only by a newer version, compared as numbers", async () => {
        await run(await remote("0.9.0"));
        writeFileSync(join(dir, "stale.txt"), "");
        await run(await remote("0.10.0"));
        expect(installed()).toBe("0.10.0");
        expect(existsSync(join(dir, "stale.txt"))).toBe(false);
        asked = [];
        for (const v of ["0.10.0", "0.9.9"]) await run(await remote(v));
        expect(installed()).toBe("0.10.0");
        expect(asked.every((u) => u.endsWith("/version.txt"))).toBe(true);
    });

    it("stays when the update fails or needs a newer engine", async () => {
        await run(await remote("0.4.1"));
        for (const [fetch, why] of [
            [offline, /ENOTFOUND/],
            [await remote("0.5.0", { archive: false }), /HTTP 503/],
            [await remote("0.5.1", { text: "<html>" }), /not a version/],
            [await remote("0.7.0", { schema: SCHEMA_VERSION + 1 }), /this espyal provides/],
        ] as const) {
            notes = [];
            expect(await run(fetch)).toBe(dir);
            expect(notes.at(-1)).toMatch(/not updated, using 0\.4\.1/);
            expect(notes.at(-1)).toMatch(why);
            expect(installed()).toBe("0.4.1");
        }
        expect(readdirSync(join(home, ".espyal"))).toEqual(["espyal-queries"]);
    });

    it("fails without a snapshot, saying what to do", async () => {
        const e = await run(offline).catch((x) => x);
        expect(e).toBeInstanceOf(QueryPackError);
        expect(e.message).toMatch(/cannot download espyal-queries .*ENOTFOUND.*--queries <dir> or ESPYAL_QUERIES/);
    });

    it("survives two first runs at once, and leaves a Git checkout alone", async () => {
        const fetch = await remote("0.4.1");
        await Promise.all([run(fetch), run(fetch)]);
        expect(installed()).toBe("0.4.1");
        mkdirSync(join(dir, ".git"));
        asked = [];
        await run(await remote("0.5.0"));
        expect([installed(), asked]).toEqual(["0.4.1", []]);
    });
});
