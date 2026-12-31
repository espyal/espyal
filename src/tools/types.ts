// Command semantics: what a development tool runs because of the repository's configuration. A model says which command
// lines run something, where the configuration is and which code it defines. It holds no security rule. Models read the
// repository snapshot only: no tool is ever run to learn its targets.
import { posix } from "node:path";
import type { Dialect } from "../bash/frontend.js";
import { formatOf, parseConfig, type Cfg, type Format } from "./config.js";
import type { Src } from "./source.js";

export type Effect =
    "installs" | "publishes" | "network" | "writes-repository" | "writes-release" | "runs-configuration";
/** definite: runs whenever the command does; conditional: on a condition the reason names; possible: one of several
 * candidates, the command line or configuration does not say which. */
export type Resolution = "definite" | "conditional" | "possible";

/** Code that a configuration file defines under a name. `key`: its identity in the file (the same target reached with
 * other overridden variables has other text, hence another key). */
export type Target = {
    type: "BuildTarget" | "Hook";
    file: string;
    key: string;
    name: string;
    start: number; // where the file declares it
    end: number;
    code: Src | null; // null: not shell code; `reason` says what it is
    reason?: string;
    dialect: Dialect;
    dir: string; // where it runs, relative to the repository; "?" unknown
    external?: { name: string; props: Record<string, unknown> }; // code from elsewhere that the target names
    props?: Record<string, unknown>;
    needs?: string[]; // keys of the targets of the same file that run before it
};
/** An argument (index in the command's arguments) given to a named variable or parameter of the target. */
export type Input = { name: string; arg: number };
export type Step = {
    target?: Target;
    unresolved?: { name: string; reason: string; file?: string };
    resolution?: Resolution; // default: definite
    reason?: string;
    args?: number[]; // arguments that become `"$@"`
    inputs?: Input[];
    isolated?: string[]; // runs in a container: only these variables of the environment reach it, and no file
    install?: true; // only installed, not run
};
export type Outcome = {
    configs?: string[]; // files that decide what runs
    steps?: Step[];
    effects?: Effect[];
    exec?: number; // the command runs the command that starts at this argument
};
export type Call = {
    name: string;
    /** null: not static. A computed word that starts with a static `NAME=` or `--option=` keeps that start, then "\0". */
    args: (string | null)[];
    cwd: string; // relative to the repository; "?" unknown
    env: ReadonlySet<string>; // variables the script itself exports to the command
    repo: Repo;
};
export type Model = {
    name: string;
    commands: string[];
    docs: string;
    /** null: this command line runs nothing the repository defines. */
    resolve(c: Call): Outcome | null;
};

/** The repository snapshot, read on demand. */
export class Repo {
    private texts = new Map<string, string | null>();
    private trees = new Map<string, Cfg | null>();
    constructor(
        readonly paths: ReadonlySet<string>,
        private readonly read: (path: string) => string | null
    ) {}
    has = (path: string) => this.paths.has(path);
    text(path: string): string | null {
        if (!this.texts.has(path)) this.texts.set(path, this.has(path) ? this.read(path) : null);
        return this.texts.get(path)!;
    }
    /** The text of a file that was read. */
    loaded = (path: string): string | null => this.texts.get(path) ?? null;
    /** The configuration tree of a file; null: not there, or a syntax error. */
    config(path: string, format: Format | null = formatOf(path)): Cfg | null {
        const k = `${format}\0${path}`;
        if (!this.trees.has(k)) {
            const t = format && this.text(path);
            this.trees.set(k, t ? parseConfig(t, format) : null);
        }
        return this.trees.get(k)!;
    }
    /** The first of `names` in `dir`. */
    first(dir: string, names: readonly string[]): string | null {
        return names.map((n) => posix.join(dir, n)).find(this.has) ?? null;
    }
    /** The first of `names` in `dir` or the closest directory above it. */
    up(dir: string, names: readonly string[]): string | null {
        if (dir === "?" || dir.startsWith("/") || dir.startsWith("..")) return null;
        for (let d = posix.normalize(dir); ; d = posix.dirname(d)) {
            const f = this.first(d, names);
            if (f || d === ".") return f;
        }
    }
}

export const inDir = (dir: string, path: string) => (path.startsWith("/") ? path : posix.join(dir, path));
/** A step for a file that is needed and not there. */
export function missing(path: string): Step {
    const reason = path.startsWith("?")
        ? "working directory unknown"
        : path.startsWith("/")
          ? "absolute path (outside the repository)"
          : path === ".." || path.startsWith("../")
            ? "path leaves the repository"
            : `no file ${path} in the repository`;
    return { unresolved: { name: posix.basename(path), reason } };
}
export const unresolved = (name: string, reason: string, file?: string): Step => ({
    unresolved: { name, reason, file },
});
/** Code of the repository runs that Espyal does not read. */
export const opaque = (name: string, reason: string, file?: string): Step => ({
    ...unresolved(name, reason, file),
    resolution: "possible",
});
export const syntaxError = (path: string): Step => unresolved(posix.basename(path), `${path} does not parse`, path);

/** A command line split into options and operands. `valued`: options whose value is the next word. `stop`: the first
 * operand ends the options (the rest belongs to what runs). */
export function options(args: (string | null)[], valued: string, stop = false, from = 0) {
    const takes = new Set(valued.split(" "));
    const opts = new Map<string, { value: string | null; arg: number }[]>();
    const pos: number[] = [];
    let rest = args.length; // the first word after `--`, or after the operand that stopped
    for (let i = from; i < args.length; i++) {
        const a = args[i];
        if (a === "--") {
            rest = i + 1;
            break;
        }
        if (a === null || !a.startsWith("-") || a === "-") {
            pos.push(i);
            if (!stop) continue;
            rest = i + 1;
            break;
        }
        const eq = a.startsWith("--") ? a.indexOf("=") : -1;
        const name = eq > 0 ? a.slice(0, eq) : a;
        const next = eq < 0 && takes.has(name) && i + 1 < args.length;
        const value = eq > 0 ? a.slice(eq + 1) : next ? args[i + 1] : "";
        const v = { value: value?.includes("\0") ? null : value, arg: next ? i + 1 : i };
        opts.set(name, [...(opts.get(name) ?? []), v]);
        if (next) i++;
    }
    const get = (...names: string[]) => names.flatMap((n) => opts.get(n) ?? []);
    return {
        pos,
        rest,
        all: get,
        has: (...names: string[]) => get(...names).length > 0,
        /** The last value given: undefined when the option is absent, null when it is computed. */
        value: (...names: string[]) => get(...names).at(-1)?.value,
    };
}
export const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i);
/** Paths matching a glob of directories (`packages/*`, `apps/**`). */
export function globRe(glob: string): RegExp {
    const body = glob
        .replace(/^\.\//, "")
        .replace(/\/$/, "")
        .split("/")
        .map((p) => (p === "**" ? "\0" : p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")))
        .join("/")
        .replace(/\0\//g, "(?:.*/)?")
        .replace(/\/?\0/g, "(?:/.*)?");
    return new RegExp(`^${body}$`);
}
