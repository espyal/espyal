// GNU make: rules, prerequisites, variables and recipes of a makefile, read statically. Functions such as $(shell …),
// pattern rules and computed names are not evaluated.
import { posix } from "node:path";
import { cat, made, replace, separate, slice, trim, UNKNOWN_VALUE, verbatim, type Src } from "./source.js";
import {
    inDir,
    missing,
    options,
    unresolved,
    type Call,
    type Input,
    type Model,
    type Outcome,
    type Repo,
    type Step,
    type Target,
} from "./types.js";

type Rule = {
    name: string;
    start: number;
    end: number;
    prereqs: Src[];
    recipe: Src[];
    conditional: boolean;
    file: string;
};
type Var = { value: Src; weak: boolean; dynamic: boolean };
type Makefile = {
    rules: Map<string, Rule[]>;
    vars: Map<string, Var>;
    goal: string | null;
    patterns: boolean;
    problems: string[];
};
const NAMES = ["GNUmakefile", "makefile", "Makefile"];
const AUTOMATIC =
    /\$(?:\$|([@<^+?*%|])|\(([@<^+?*%|])[DF]?\)|\((\w[\w.-]*)\)|\{(\w[\w.-]*)\}|([A-Za-z])|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)|\{[^{}]*\})/g;

function read(repo: Repo, file: string, into: Makefile, seen: Set<string>) {
    if (seen.has(file)) return;
    seen.add(file);
    const text = repo.text(file)!;
    // Physical lines joined at a trailing backslash; recipe lines keep theirs (the shell reads them).
    const logical: { start: number; end: number }[] = [];
    let start = 0;
    for (let at = 0; at <= text.length;) {
        let nl = text.indexOf("\n", at);
        if (nl < 0) nl = text.length;
        if (/(^|[^\\])(\\\\)*\\$/.test(text.slice(at, nl)) && nl < text.length) {
            at = nl + 1;
            continue;
        }
        logical.push({ start, end: nl });
        at = start = nl + 1;
    }
    let current: Rule[] = [];
    let depth = 0;
    let define = false;
    for (const l of logical) {
        const raw = text.slice(l.start, l.end);
        if (define) {
            if (/^\s*endef\b/.test(raw)) define = false;
            continue;
        }
        if (raw.startsWith("\t")) {
            for (const r of current) {
                r.recipe.push(verbatim(text, l.start + 1, l.end));
                r.end = l.end;
            }
            continue;
        }
        const t = raw.trim();
        if (!t || t.startsWith("#")) continue;
        if (/^(ifeq|ifneq|ifdef|ifndef)\b/.test(t)) depth++;
        else if (/^endif\b/.test(t)) depth--;
        if (/^(ifeq|ifneq|ifdef|ifndef|else|endif|vpath|unexport|undefine)\b/.test(t)) continue;
        if (/^(override\s+)?define\b/.test(t)) {
            define = true;
            continue;
        }
        const inc = /^(-?include|sinclude)\s+(.+)$/.exec(t);
        if (inc) {
            for (const f of inc[2].replace(/\s#.*/, "").split(/\s+/)) {
                const p = posix.join(posix.dirname(file), f);
                if (/[$*?]/.test(f)) into.problems.push(`include ${f} is computed`);
                else if (repo.has(p)) read(repo, p, into, seen);
                else if (inc[1] === "include") into.problems.push(`include ${f} is not in the repository`);
            }
            continue;
        }
        const v = /^(?:(?:export|override|private)\s+)*([\w.-]+)\s*(:::?=|:=|\?=|\+=|!=|=)\s*/.exec(t);
        if (v) {
            const from = l.start + raw.indexOf(t) + v[0].length;
            const value = trim(replace(verbatim(text, from, l.end), /\s+#.*$|\\\n/g, () => " "));
            const had = into.vars.get(v[1]);
            const add = v[2] === "+=" && had;
            const next: Var = {
                value: add ? cat(had.value, made(" "), value) : value,
                weak: v[2] === "?=" || (!!add && had.weak),
                // Set in a conditional branch, or by a command: which value holds is not known.
                dynamic: v[2] === "!=" || (!!had && !add && depth > 0) || (!!add && had.dynamic),
            };
            if (v[1] === ".DEFAULT_GOAL") into.goal = value.text;
            else if (!(v[2] === "?=" && had)) into.vars.set(v[1], next);
            current = [];
            continue;
        }
        if (/^export\b/.test(t)) continue;
        const colon = /^((?:[^:=#$]|\$[({][^)}]*[)}])+?)\s*(&?::?)(?!=)/.exec(raw);
        current = [];
        if (!colon) continue;
        const bodyAt = l.start + colon[0].length;
        const semi = text.slice(bodyAt, l.end).indexOf(";");
        const deps = replace(verbatim(text, bodyAt, semi < 0 ? l.end : bodyAt + semi), /#.*$|\\\n/g, () => " ");
        if (/^\s*[\w.-]+\s*[:?+]?=/.test(deps.text)) continue; // a target-specific variable
        for (const m of colon[1].matchAll(/\S+/g)) {
            const name = m[0];
            if (name.includes("%") || /^\.[a-z]+(\.[a-z]+)?$/.test(name)) {
                into.patterns = true;
                continue;
            }
            if (name === ".PHONY" || /^\.[A-Z_]+$/.test(name)) continue;
            if (name.includes("$")) {
                into.problems.push(`a target name is computed (${name})`);
                continue;
            }
            const at = l.start + m.index;
            const r: Rule = {
                name,
                start: at,
                end: l.end,
                prereqs: [deps],
                recipe: semi < 0 ? [] : [verbatim(text, bodyAt + semi + 1, l.end)],
                conditional: depth > 0,
                file,
            };
            into.goal ??= name.startsWith(".") && !name.includes("/") ? null : name;
            into.rules.set(name, [...(into.rules.get(name) ?? []), r]);
            current.push(r);
        }
    }
}

const cache = new WeakMap<Repo, Map<string, Makefile>>();
function makefile(repo: Repo, file: string): Makefile {
    let m = cache.get(repo);
    if (!m) cache.set(repo, (m = new Map()));
    let f = m.get(file);
    if (!f) {
        m.set(file, (f = { rules: new Map(), vars: new Map(), goal: null, patterns: false, problems: [] }));
        read(repo, file, f, new Set());
    }
    return f;
}

function make(c: Call): Outcome | null {
    const o = options(
        c.args,
        "-C --directory -f --file --makefile -I --include-dir -o --old-file -W --what-if --eval -l --load-average"
    );
    if (o.has("-v", "--version", "-h", "--help", "-n", "--just-print", "--dry-run", "--recon")) return null;
    let dir = c.cwd;
    for (const d of o.all("-C", "--directory")) dir = d.value === null ? "?" : inDir(dir, d.value);
    const f = o.value("-f", "--file", "--makefile");
    const file = f ? inDir(dir, f) : f === null ? null : (c.repo.first(dir, NAMES) ?? inDir(dir, "Makefile"));
    const effects: Outcome["effects"] = ["runs-configuration"];
    if (file === null) return { steps: [unresolved("make", "makefile name computed at run time")], effects };
    if (!c.repo.has(file)) return { steps: [missing(file)], effects };
    const mk = makefile(c.repo, file);

    // `NAME=value` operands override the makefile and are in the environment of every recipe.
    const inputs: Input[] = [];
    const goals: (string | null)[] = [];
    o.pos.forEach((i, n) => {
        const a = c.args[i];
        const assign = /^([A-Za-z_][\w.-]*)(?::|\?|\+)?=/.exec(a ?? "");
        if (assign) inputs.push({ name: assign[1], arg: i });
        // `-j 4`: the number is the option's.
        else if (!(a && /^\d+$/.test(a) && ["-j", "--jobs"].includes(c.args[i - 1] ?? "") && n >= 0)) goals.push(a);
    });
    const over = new Set(inputs.map((x) => x.name));
    for (const [n, v] of mk.vars) if (v.weak && c.env.has(n)) over.add(n);
    const variant = [...over].filter((n) => /^\w+$/.test(n)).sort();

    const expand = (s: Src, rule: Rule | null, depth = 0): Src =>
        replace(s, AUTOMATIC, (m) => {
            if (m[0] === "$$") return "$";
            const auto = m[1] ?? m[2];
            const name = m[3] ?? m[4] ?? m[5];
            if (auto) {
                if (auto === "@" && rule) return rule.name;
                const deps = rule ? prereqs(rule.name) : [];
                if (auto === "<" && deps.length) return deps[0];
                if ("^+".includes(auto) && deps.length) return deps.join(" ");
                return UNKNOWN_VALUE;
            }
            if (!name) return UNKNOWN_VALUE;
            if (name === "MAKE") return "make";
            if (name === "CURDIR") return ".";
            if (over.has(name)) return { name, from: "env" };
            const v = mk.vars.get(name);
            if (!v) return IMPLICIT[name] ?? { name, from: "env" };
            if (v.dynamic || depth > 8) return UNKNOWN_VALUE;
            const x = expand(v.value, rule, depth + 1);
            // The text stands where it is used, not where the variable is set.
            return { text: x.text, holes: x.holes };
        });
    function prereqs(name: string): string[] {
        return (mk.rules.get(name) ?? []).flatMap((r) =>
            r.prereqs.flatMap((p) => {
                const x = expand(p, null);
                return x.text.split(/\s+/).filter((w) => w && w !== "|" && !w.includes("___"));
            })
        );
    }
    const steps: Step[] = [];
    const seen = new Set<string>();
    const visit = (name: string, possible?: string) => {
        if (seen.has(name)) return;
        seen.add(name);
        const rules = mk.rules.get(name)!;
        const deps = prereqs(name).filter((d) => mk.rules.has(d));
        deps.forEach((d) => visit(d, possible));
        // The last recipe wins (each `::` rule has its own: all are kept in order).
        const r = rules.findLast((x) => x.recipe.length) ?? rules[0];
        const shell = mk.vars.get("SHELL")?.value.text ?? "";
        const recipe = r.recipe.map((l) => {
            const x = trim(l);
            const p = /^[@+\-\s]+/.exec(x.text);
            return expand(p ? slice(x, p[0].length) : x, r);
        });
        const target: Target = {
            type: "BuildTarget",
            file: r.file,
            key: [name, ...variant].join("\0"),
            name,
            start: r.start,
            end: r.end,
            code: recipe.length ? separate(recipe) : null,
            dialect: /bash/.test(shell) ? "bash" : "posix",
            dir,
            needs: deps.map((d) => [d, ...variant].join("\0")),
        };
        const cond = !possible && r.conditional;
        steps.push({
            target,
            inputs,
            ...(possible ? { resolution: "possible", reason: possible } : {}),
            ...(cond ? { resolution: "conditional", reason: "the rule is in a conditional part of the makefile" } : {}),
        });
    };
    const wanted = goals.length ? goals : mk.goal ? [mk.goal] : [];
    if (!wanted.length) steps.push(unresolved("make", `no default goal in ${file}`, file));
    for (const g of wanted) {
        if (g === null) for (const n of mk.rules.keys()) visit(n, "goal computed at run time");
        else if (mk.rules.has(g)) visit(g);
        else {
            const why = mk.problems[0] ?? (mk.patterns ? "a pattern rule may match" : null);
            steps.push(unresolved(g, `no rule for ${g} in ${file}${why ? ` (${why})` : ""}`, file));
        }
    }
    return { configs: [file], steps, effects };
}
// Implicit variables with a fixed default (GNU make manual, "Variables Used by Implicit Rules").
const IMPLICIT: Record<string, string> = { CC: "cc", CXX: "g++", AR: "ar", RM: "rm -f", SHELL: "/bin/sh" };

export const MAKE_MODELS: Model[] = [
    {
        name: "make",
        commands: ["make", "gmake"],
        docs: "https://www.gnu.org/software/make/manual/make.html",
        resolve: make,
    },
];
