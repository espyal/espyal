// Phase 7 action-summary registry: the resolution hierarchy (a pure function of the `uses:` text) and the structural
// validity of every model. Nothing here reads the research notes or any action's code: the rule ids are listed below.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { citedRules, MODELS, resolveAction } from "../src/actions/registry.js";
import { RULES } from "../src/actions/rules.js";

const SRC = new URL("../src/actions/", import.meta.url).pathname;
const CO440 = "11d5960a326750d5838078e36cf38b85af677262";
const CO422 = "11bd71901bbe5b1630ceea73d27597364c9af683";
const GS9 = "3a2844b7e9c422d3c10d287c895573f7108da1b3";
const CA610 = "55cc8345863c7cc4c66a329aec7e433d2d1c52a9";

/** Every rule id of the Phase 7 primary-source notes (main part and Supplement). */
const range = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i + 1}`);
const KNOWN = [
    ...range("R", 11),
    "RV1",
    ...range("GS", 17),
    "GS-VER",
    ...range("CO", 11),
    "CO-V4",
    ...range("UA", 9),
    "UA-V4",
    ...range("DA", 7),
    ...range("DW", 10),
    ...range("CA", 15),
    ...range("NV", 14),
    ...["S1.1", "S1.2", "S1.3", "S1.4", "S2.1", "S2.2", "S2.3", "S2-CORE"],
];

const summary = (uses: string) => {
    const r = resolveAction(uses);
    if (r.resolution !== "summary") throw new Error(`${uses}: ${JSON.stringify(r)}`);
    return { action: r.model.action, version: r.version, match: r.match, certainty: r.certainty, mutable: r.mutable };
};
const opaque = (uses: string) => {
    const r = resolveAction(uses);
    if (r.resolution !== "opaque") throw new Error(`${uses}: ${r.resolution}`);
    return r.reason;
};

describe("resolveAction", () => {
    it("selects a model by exact commit, release tag or major tag", () => {
        expect(summary(`actions/checkout@${CO440}`)).toEqual({
            action: "actions/checkout",
            version: "v4.4.0",
            match: "revision",
            certainty: "definite",
            mutable: false,
        });
        expect(summary(`actions/checkout@${CO422}`).version).toBe("v4.2.2");
        expect(summary("actions/checkout@v4.2.2")).toMatchObject({ version: "v4.2.2", match: "tag", mutable: true });
        // @v4 selects the line model (its stable facts), never v4.4.0, though v4 currently names the v4.4.0 commit.
        expect(summary("actions/checkout@v4")).toMatchObject({
            version: "v4 line",
            match: "major",
            certainty: "definite",
        });
        // A major tag of a model verified at one commit only: the facts are possible (the tag may have moved).
        expect(summary("actions/github-script@v9")).toMatchObject({
            version: "v9.0.0",
            match: "major",
            certainty: "possible",
        });
        expect(summary(`actions/github-script@${GS9}`)).toMatchObject({ match: "revision", certainty: "definite" });
        expect(summary("dawidd6/action-download-artifact@v6")).toMatchObject({ match: "tag", certainty: "definite" });
    });

    it("keeps short SHAs, branches, other tags and unknown majors of a modelled action opaque, naming the verified versions", () => {
        expect(opaque("actions/checkout@11d5960")).toBe(
            "unsupported version: 11d5960; verified: v4.4.0 (11d5960), v4.2.2 (11bd719), v4"
        );
        expect(opaque("actions/checkout@main")).toMatch(/^unsupported version: main; /);
        expect(opaque("actions/checkout@v4.1.0")).toMatch(/^unsupported version: v4.1.0; /);
        expect(opaque("actions/checkout@v3")).toMatch(/^unsupported version: v3; /);
        expect(opaque("actions/github-script@v7")).toBe("unsupported version: v7; verified: v9.0.0 (3a2844b), v9");
        expect(opaque("dawidd6/action-download-artifact@v2")).toMatch(/^unsupported version: v2; /);
        expect(opaque(`actions/checkout@${CO440.toUpperCase()}`)).toMatch(/^unsupported version/);
    });

    it("matches owner/repo/path exactly and case-insensitively, never a fork owner or another path", () => {
        expect(summary(`Actions/Checkout@${CO440}`).version).toBe("v4.4.0");
        expect(opaque(`someone/checkout@${CO440}`)).toBe("no summary");
        expect(opaque(`someone/actions-checkout@${CO440}`)).toBe("no summary");
        expect(opaque(`actions/checkout/sub@${CO440}`)).toBe("no summary");
        expect(opaque("actions/setup-node@v4")).toBe("no summary");
    });

    it("resolves sub-path actions on their own", () => {
        expect(summary(`actions/cache/save@${CA610}`)).toMatchObject({
            action: "actions/cache/save",
            version: "v6.1.0",
        });
        expect(summary("actions/cache/restore@v4")).toMatchObject({
            action: "actions/cache/restore",
            version: "v4 line",
        });
        expect(summary(`actions/cache@${CA610}`).action).toBe("actions/cache");
    });

    it("treats local actions as native and container images as opaque; a comment is never part of the ref", () => {
        expect(resolveAction("./.github/actions/x")).toEqual({ resolution: "native" });
        expect(resolveAction("docker://alpine:3.20").resolution).toBe("opaque");
        expect(opaque(`actions/checkout@${CO440} # v4.4.0`)).toBe("not an action reference");
        expect(opaque("actions/checkout@0000000000000000000000000000000000000000")).toMatch(/^unsupported version/);
    });
});

describe("registry models", () => {
    it("cite only known rules, each with a citation", () => {
        expect([...RULES.keys()].filter((id) => !KNOWN.includes(id))).toEqual([]);
        for (const m of MODELS) {
            const cited = citedRules(m);
            expect(cited.length, m.action).toBeGreaterThan(0);
            expect(
                cited.filter((id) => !RULES.has(id)),
                `${m.action}@${m.version}`
            ).toEqual([]);
        }
        for (const r of RULES.values()) expect(r.cite.length, r.id).toBeGreaterThan(5);
    });

    it("declare each input and output once, and transfers only between declared ones", () => {
        for (const m of MODELS) {
            const at = `${m.action}@${m.version}`;
            const ins = m.inputs.map((i) => i.name.toLowerCase());
            const outs = m.outputs.map((o) => o.name.toLowerCase());
            expect(new Set(ins).size, at).toBe(ins.length);
            expect(new Set(outs).size, at).toBe(outs.length);
            for (const t of m.transfers) {
                expect(ins, at).toContain(t.from.toLowerCase());
                expect(outs, at).toContain(t.to.toLowerCase());
                expect(t.rules.length, at).toBeGreaterThan(0);
            }
            // An output documented as an input's value has a transfer from it.
            for (const o of m.outputs.filter((x) => x.value === "input"))
                expect(
                    m.transfers.map((t) => t.to),
                    at
                ).toContain(o.name);
            for (const e of m.effects)
                for (const i of e.inputs ?? []) expect(ins, `${at} effect`).toContain(i.toLowerCase());
            expect(m.manifest.length, at).toBeGreaterThan(0);
            expect(m.action, at).toBe(m.action.toLowerCase());
            for (const r of m.revisions) expect(r.sha, at).toMatch(/^[0-9a-f]{40}$/);
            expect(
                m.tags.every((t) => m.revisions.some((r) => r.tag === t)),
                at
            ).toBe(true);
        }
    });

    it("give major-line models only the defaults their line's research states for every tag", () => {
        const defaults = MODELS.filter((m) => !m.revisions.length).flatMap((m) =>
            m.inputs.filter((i) => i.default !== undefined).map((i) => `${m.action} ${i.name}`)
        );
        expect(defaults.sort()).toEqual([
            "actions/checkout persist-credentials",
            "actions/download-artifact repository",
            "actions/download-artifact run-id",
        ]);
    });

    it("give each commit, tag and major of an action to one model only", () => {
        const seen = new Map<string, string>();
        for (const m of MODELS)
            for (const ref of [...m.revisions.map((r) => r.sha), ...m.tags, ...(m.major ? [m.major] : [])]) {
                const k = `${m.action}@${ref}`;
                expect(seen.get(k), k).toBeUndefined();
                seen.set(k, m.version);
            }
    });

    it("model github-script only at v9.0.0, with an embedded script and an open set of outputs", () => {
        const gs = MODELS.filter((m) => m.action === "actions/github-script");
        expect(gs.map((m) => m.version)).toEqual(["v9.0.0"]);
        expect(gs[0].embedded?.parameters.map((p) => p.name)).toEqual([
            "require",
            "__original_require__",
            "github",
            "octokit",
            "getOctokit",
            "context",
            "core",
            "exec",
            "glob",
            "io",
        ]);
    });

    it("use neutral, descriptive vocabulary", () => {
        const text = JSON.stringify([MODELS, [...RULES.values()]]).toLowerCase();
        for (const w of ["attacker", "untrusted", "injection", "taint", "malicious", "vulnerab", "exploit", "poison"])
            expect(text, w).not.toMatch(new RegExp(`\\b${w}`)); // "certainty" contains "taint"
    });

    it("are language independent: src/actions imports no frontend, graph or parser module", () => {
        const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
        expect(files.length).toBeGreaterThan(3);
        for (const f of files) {
            const code = readFileSync(join(SRC, f), "utf8");
            const specs = [...code.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
            for (const s of specs) {
                expect(s, `${f}: ${s}`).not.toMatch(
                    /(^|\/)(yaml|gha|bash|javascript)(\/|$)|(^|\/)graph(\.js)?$|^@babel\//
                );
                expect(s.startsWith("./") || s.startsWith("node:"), `${f}: ${s}`).toBe(true);
            }
        }
    });
});
