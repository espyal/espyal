// The default query pack: a snapshot of the main branch of espyal-queries in ~/.espyal/espyal-queries. It is downloaded
// on first use and replaced when the branch's version.txt is newer. Its modules run in the same sandbox as any pack.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { NO_PACK, QueryPackError, readManifest } from "./load.js";

const VERSION_URL = "https://raw.githubusercontent.com/espyal/espyal-queries/main/version.txt";
const ARCHIVE_URL = "https://codeload.github.com/espyal/espyal-queries/tar.gz/refs/heads/main";
const WANTED = /^[^/]+\/((package\.json|version\.txt|CHANGELOG\.md|LICENSE)$|(lib|rules)(\/|$))/;

export const snapshotDir = () => join(homedir(), ".espyal", "espyal-queries");

const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())?.slice(1).map(Number);
const older = (a: number[], b: number[]) => {
    const i = a.findIndex((x, k) => x !== b[k]);
    return i >= 0 && a[i] < b[i];
};
const versionOf = (dir: string) => {
    const f = join(dir, "version.txt");
    return existsSync(f) ? parse(readFileSync(f, "utf8")) : undefined;
};

/** Download the snapshot at `dir` if it is missing or older than the main branch, and return `dir`. A failed update
 * keeps the snapshot that is there; only a failed first download throws. */
export async function updateSnapshot({
    dir = snapshotDir(),
    fetch = globalThis.fetch,
    note = (s: string) => console.error(s),
} = {}): Promise<string> {
    if (existsSync(join(dir, ".git"))) return dir; // someone's own checkout: never replaced
    const get = async (url: string, ms: number) => {
        const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
        if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
        return r;
    };
    let tmp: string | undefined;
    try {
        const text = (await (await get(VERSION_URL, 5_000)).text()).trim();
        const remote = parse(text);
        if (!remote) throw new Error(`${VERSION_URL}: not a version`);
        const local = versionOf(dir);
        if (local && !older(local, remote)) return dir;
        note(`[i] ${local ? `updating espyal-queries ${local.join(".")} to` : "downloading espyal-queries"} ${text}`);
        mkdirSync(dirname(dir), { recursive: true });
        tmp = mkdtempSync(`${dir}-`);
        const next = join(tmp, "new");
        const old = join(tmp, "old");
        mkdirSync(next);
        const { extract } = await import("tar");
        await extract({
            input: await (await get(ARCHIVE_URL, 60_000)).arrayBuffer(),
            cwd: next,
            strip: 1,
            preserveOwner: false,
            filter: (path, entry) => WANTED.test(path) && ["File", "Directory"].includes(entry.type),
        });
        // shortcut: an engine too old for the newest pack downloads it again on every run, until espyal is upgraded.
        readManifest(next);
        if (!versionOf(next)) throw new Error("the downloaded pack has no version.txt");
        if (existsSync(dir)) renameSync(dir, old);
        try {
            renameSync(next, dir);
        } catch (e) {
            if (!existsSync(dir) && existsSync(old)) renameSync(old, dir);
            throw e;
        }
    } catch (e) {
        const { message, cause } = e as Error;
        const why = cause instanceof Error ? `${message}: ${cause.message}` : message;
        const have = versionOf(dir); // also after another process installed it first
        if (!have) throw new QueryPackError(`cannot download espyal-queries to ${dir}: ${why}. ${NO_PACK}`);
        note(`[!] espyal-queries not updated, using ${have.join(".")}: ${why}`);
    } finally {
        if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
    return dir;
}
