// Output formats of a rule run: deterministic JSON, SARIF 2.1.0 and a concise text summary.
import type { EsqChain, EsqFinding, EsqLocation, EsqResult, EsqRuleMeta, Severity } from "./api.js";

/** Deterministic JSON (the result is built in a fixed order and sorted). */
export const toJson = (r: EsqResult) => JSON.stringify(r, null, 2) + "\n";

// js-recon's map from severity to SARIF level (src/taintwire/index.ts).
const LEVEL: Record<Severity, "note" | "warning" | "error"> = {
    info: "note",
    low: "note",
    medium: "warning",
    high: "error",
    critical: "error",
};

const label = (l: EsqLocation) => `${l.type}${l.name !== null ? ` ${JSON.stringify(l.name)}` : ""}`;
const where = (l: EsqLocation) => (l.file ? `${l.file}:${l.startLine}:${l.startCol}` : "(no file)");

/** The settings that keep a finding from being reachable, each once. */
const blocked = (f: EsqFinding) => [...new Set(f.blockedBy!.map((b) => b.detail))].join("; ");

/** What a chain says in one line. */
const summary = (c: EsqChain) =>
    `${c.target} ${where(c.sink.location)} [${c.state}${c.interaction === "maintainer" ? ", needs a person of the project" : ""}]`;

/** A SARIF location: physical when the node has a file, else logical (contexts, secrets, action models). */
function location(l: EsqLocation, message?: string) {
    const msg = message === undefined ? {} : { message: { text: message } };
    if (!l.file) return { logicalLocations: [{ name: label(l), fullyQualifiedName: l.node, kind: "object" }], ...msg };
    const region: Record<string, number> = {};
    if (l.startLine !== null) region.startLine = l.startLine;
    if (l.startCol !== null) region.startColumn = l.startCol;
    if (l.endLine !== null) region.endLine = l.endLine;
    if (l.endCol !== null) region.endColumn = l.endCol;
    return {
        physicalLocation: { artifactLocation: { uri: l.file }, ...(region.startLine && { region }) },
        logicalLocations: [{ name: label(l), fullyQualifiedName: l.node, kind: "object" }],
        ...msg,
    };
}

function sarifRule(r: EsqRuleMeta) {
    const url = r.references.find((x) => /^https?:\/\//.test(x));
    return {
        id: r.id,
        name: r.name,
        shortDescription: { text: r.name },
        fullDescription: { text: r.description },
        help: { text: r.remediation },
        ...(url && { helpUri: url }),
        defaultConfiguration: { level: LEVEL[r.severity] },
        properties: {
            tags: [...(r.tags ?? []), ...(r.cwe ?? []).map((c) => `external/cwe/${c.toLowerCase()}`)],
            kind: r.kind,
            severity: r.severity,
            invariant: r.invariant,
            references: r.references,
            ...(r.cwe && { cwe: r.cwe }),
            ...(r.taxonomy && { taxonomy: r.taxonomy }),
            ...(r.ruleset && { ruleset: r.ruleset }),
            ...(r.red && { red: true }),
            ...(r.limitations && { limitations: r.limitations }),
        },
    };
}

function result(f: EsqFinding, index: number, chains: EsqChain[] | undefined) {
    const path = f.evidence.path;
    return {
        ruleId: f.ruleId,
        rule: { id: f.ruleId, index, toolComponent: { index: 0 } },
        level: LEVEL[f.severity],
        message: {
            text: `${f.message}${f.source ? ` (from ${label(f.source)})` : ""}${f.suppression ? ` [suppressed: ${f.suppression.reason}]` : ""}${f.blockedBy ? ` [not reachable: ${blocked(f)}]` : ""}`,
        },
        locations: [location(f.location)],
        // Only located places: a related location without a file (a context, a secret) is named in the message.
        ...(f.related.some((l) => l.file) && {
            relatedLocations: f.related
                .filter((l) => l.file)
                .map((l, i) => ({ id: i + 1, ...location(l, `${l.role}: ${label(l)}`) })),
        }),
        ...(path && {
            codeFlows: [
                {
                    threadFlows: [
                        {
                            locations: path.nodes.map((n, i) => {
                                const into = path.edges[i - 1];
                                const e = path.edges[i];
                                const text = e
                                    ? `${label(n)}; ${e.kind ?? "flow"} via ${e.via ?? "?"} (${e.certainty})${e.model ? `, summary ${e.model}${e.rule ? ` (${e.rule.join(", ")})` : ""}` : ""}`
                                    : `${label(n)}; ${f.evidence.landing?.detail ?? "sink"}`;
                                return {
                                    location: location(n, text),
                                    nestingLevel: n.context.length,
                                    ...(into?.call && { kinds: [into.call === "enter" ? "call" : "return"] }),
                                };
                            }),
                        },
                    ],
                },
            ],
        }),
        partialFingerprints: { "espyal/v1": f.id },
        ...(f.suppression && {
            suppressions: [{ kind: "external", status: "accepted", justification: f.suppression.reason }],
        }),
        properties: {
            severity: f.severity,
            confidence: f.confidence,
            status: f.status,
            explanation: f.explanation,
            uncertainty: f.uncertainty,
            context: f.context,
            provenance: f.provenance,
            annotations: f.annotations,
            dedupKey: f.dedupKey,
            ...(f.blockedBy && { blockedBy: f.blockedBy }),
            ...(chains && { chains: chains.filter((c) => c.findingId === f.id) }),
        },
    };
}

/** SARIF 2.1.0: espyal as the driver, the query pack as `tool.extensions[0]` with the rules; unknown flows, bounds and
 * rule errors as tool execution notifications, never results. No numeric scores (`rank`, `security-severity`). */
export function toSarif(r: EsqResult) {
    const index = new Map(r.rules.map((x, i) => [x.id, i]));
    const notify = (
        level: "note" | "warning" | "error",
        id: string,
        ruleId: string,
        text: string,
        at?: EsqLocation
    ) => ({
        level,
        descriptor: { id },
        associatedRule: {
            id: ruleId,
            ...(index.has(ruleId) && { index: index.get(ruleId) }),
            toolComponent: { index: 0 },
        },
        message: { text },
        ...(at && { locations: [location(at)] }),
    });
    return {
        $schema: "https://json.schemastore.org/sarif-2.1.0.json",
        version: "2.1.0",
        runs: [
            {
                tool: {
                    driver: {
                        name: "espyal",
                        version: r.tool.version,
                        properties: {
                            queryApi: r.tool.queryApi,
                            graphSchema: r.graphSchema,
                            ...(r.settings && { settings: r.settings }),
                            ...(r.hiddenFindings !== undefined && { hiddenFindings: r.hiddenFindings }),
                            ...(r.sinks && { sinks: r.sinks }),
                        },
                    },
                    extensions: [{ name: r.pack.name, version: r.pack.version, rules: r.rules.map(sarifRule) }],
                },
                invocations: [
                    {
                        executionSuccessful: r.errors.length === 0,
                        toolExecutionNotifications: [
                            ...r.errors.map((e) => notify("error", "espyal.rule-error", e.ruleId, e.message)),
                            ...r.unknowns.map((u) =>
                                u.reason === "opaque"
                                    ? notify(
                                          "note",
                                          "espyal.unknown-flow",
                                          u.ruleId,
                                          `${u.source ? `value from ${label(u.source)} ` : ""}reaches ${u.boundary.kind}: ${u.boundary.detail}`,
                                          u.end
                                      )
                                    : notify("warning", "espyal.truncated", u.ruleId, u.boundary.detail, u.end)
                            ),
                        ],
                    },
                ],
                results: r.findings.map((f) => result(f, index.get(f.ruleId)!, r.chains)),
            },
        ],
    };
}

/** A concise human summary. */
export function formatText(r: EsqResult): string {
    const suppressed = r.findings.filter((f) => f.suppression).length;
    const lines = [
        `espyal ${r.tool.version}, query pack ${r.pack.name}@${r.pack.version}, ${r.rules.length} rule(s): ` +
            `${r.findings.length} finding(s)${suppressed ? ` (${suppressed} suppressed)` : ""}, ` +
            `${r.unknowns.filter((u) => u.reason === "opaque").length} unknown flow(s), ` +
            `${r.unknowns.filter((u) => u.reason === "truncated").length} bound(s) hit, ${r.errors.length} rule error(s)`,
    ];
    if (r.settings) lines.push(`settings of ${r.settings.repository} on GitHub, read ${r.settings.checkedAt}`);
    if (r.hiddenFindings)
        lines.push(
            `${r.hiddenFindings} finding(s) hidden: these settings keep their workflows from starting (--show-blocked shows them)`
        );
    if (r.chains)
        lines.push(
            `${r.sinks!.length} place(s) that publish, ${r.chains.filter((c) => c.state !== "blocked").length} chain(s) from a finding to one of them, ${r.chains.filter((c) => c.state === "blocked").length} stopped by a control`
        );
    const chain = (c: EsqChain) => {
        lines.push(`  leads to ${summary(c)}`);
        for (const s of c.steps.slice(1)) lines.push(`    ${s.state}: ${s.text}`);
    };
    for (const f of r.findings) {
        lines.push(
            "",
            `${f.severity.toUpperCase()} ${f.ruleId} ${where(f.location)} [${f.confidence} confidence, ${f.status}]${f.suppression ? ` suppressed: ${f.suppression.reason}` : ""}`,
            `  ${f.message}`,
            `  at ${label(f.location)}${f.source ? `, from ${label(f.source)}${f.source.file ? ` ${where(f.source)}` : ""}` : ""}${f.evidence.path ? ` (${f.evidence.path.edges.length} hop(s), ${f.evidence.certainty})` : ""}`
        );
        if (f.blockedBy) lines.push(`  not reachable with the present settings: ${blocked(f)}`);
        const c = f.context;
        if (c.workflow || c.triggers.length)
            lines.push(
                `  in ${c.workflow ? (c.workflow.name ?? c.workflow.file) : "a definition"}${c.job ? ` / ${c.job.name}` : ""}${c.step ? ` / ${c.step.name ?? `step at line ${c.step.startLine}`}` : ""}${c.triggers.length ? ` on ${c.triggers.join(", ")}` : ""}${c.entry ? ` (${c.entry})` : ""}`
            );
        // A guard's detail already starts with its kind (`guard: <annotation text>`).
        for (const u of f.uncertainty)
            lines.push(`  ? ${u.detail.startsWith(`${u.kind}: `) ? u.detail : `${u.kind}: ${u.detail}`}`);
        r.chains?.filter((c) => c.findingId === f.id).forEach(chain);
    }
    // Chains whose finding is not reported, because its rule was not selected.
    const reported = new Set(r.findings.map((f) => f.id));
    for (const c of r.chains?.filter((c) => !reported.has(c.findingId)) ?? []) {
        lines.push(
            "",
            `${c.severity.toUpperCase()} ${c.ruleId}`,
            `  from ${c.steps[0].ruleId} ${where(c.steps[0].location)}`
        );
        chain(c);
    }
    for (const u of r.unknowns)
        lines.push(
            `${u.reason === "opaque" ? "unknown" : "bound"} ${u.ruleId}: ${u.end ? `${label(u.end)} ${where(u.end)}: ` : ""}${u.boundary.kind}: ${u.boundary.detail}`
        );
    for (const e of r.errors) lines.push(`error ${e.ruleId}: ${e.message}`);
    return lines.join("\n") + "\n";
}
