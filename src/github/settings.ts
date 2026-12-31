// Settings of a repository that only GitHub knows (environments, switched-off workflows, which events may start a run,
// token defaults), as one JSON document. Fetching them is the only thing here that uses the network, and it does so
// through a function the caller passes; the graph is built from the document offline.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Version of the document. */
export const SETTINGS_VERSION = 1;

/** One fact. `source`: `api` (GitHub said so), `observed` (follows from workflow runs) or `unknown`, with why. Unknown
 * never means "not set". */
export type Fact<T> = { value: T; source: "api" | "observed" } | { value: null; source: "unknown"; reason: string };

export type EnvironmentSettings = {
    name: string;
    /** How many people or teams may approve. Who they are is not kept. */
    reviewers: number;
    preventSelfReview: boolean;
    adminsCanBypass: boolean;
    waitMinutes: number;
    /** Rules of GitHub Apps, which decide on their own. */
    customRules: number;
    /** Which refs may deploy. */
    branches: "all" | "protected" | "custom";
};

/** What GitHub requires before something reaches the default branch, by rulesets and by classic branch protection. */
export type BranchProtection = {
    name: string;
    /** Changes need a pull request: nobody pushes directly. */
    pullRequest: boolean;
    /** Approving reviews that a pull request needs. */
    reviews: number;
    /** Checks have to pass. */
    checks: boolean;
};

export type RepositorySettings = {
    version: typeof SETTINGS_VERSION;
    repository: string;
    /** Whether the repository is on github.com, whose defaults differ from GitHub Enterprise Server's. */
    githubCom: boolean;
    checkedAt: string;
    visibility: Fact<string>;
    environments: Fact<EnvironmentSettings[]>;
    /** Workflow files and their state (`active`, `disabled_manually`, `disabled_inactivity` …). */
    workflows: Fact<{ path: string; state: string }[]>;
    /** The events that Actions policies allow: `events` null when no policy restricts them, `partial` when some policy
     * applies only to certain workflows or could not be understood. */
    eventPolicy: Fact<{ events: string[] | null; partial: boolean }>;
    /** Workflow files with a recent `pull_request_target` run that was executed, and those with one that GitHub refused
     * to start. */
    targetRuns: Fact<{ executed: string[]; notStarted: string[] }>;
    defaultTokenPermissions: Fact<string>;
    actionsCanApprovePullRequests: Fact<boolean>;
    forkPullRequestApproval: Fact<string>;
    shaPinningRequired: Fact<boolean>;
    /** Missing in documents of 0.6. */
    defaultBranch?: Fact<BranchProtection>;
};

/** Asks GitHub's REST API: `path` starts with `/repos/`. The caller owns the credentials. Must not throw for an HTTP
 * error status. */
export type GithubRequest = (path: string) => Promise<{ status: number; body: unknown }>;

// GitHub has refused pull_request_target in public repositories by default since 2026-12-02. The first full day, so that
// runs from the hours before do not count.
const ENFORCED_SINCE = "2026-12-03";
const NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- answers of an API

/** Whether `s` is `owner/name`. */
export const isRepositoryName = (s: string) => NAME.test(s) && !s.split("/").some((x) => x === "." || x === "..");

/** Read the settings of `repository` (`owner/name`). `admin`: also ask for what needs rights on the repository; leave it
 * out to save requests when there are none. Throws only when the repository itself cannot be read. */
export async function fetchSettings(
    request: GithubRequest,
    repository: string,
    { admin = true, githubCom = true, now = new Date() } = {}
): Promise<RepositorySettings> {
    if (!isRepositoryName(repository)) throw new Error(`${repository} is not a repository name (owner/name)`);
    const base = `/repos/${repository}`;
    const unknown = (reason: string) => ({ value: null, source: "unknown" as const, reason });
    const get = async <T>(path: string, read: (body: Json) => T): Promise<Fact<T>> => {
        try {
            const r = await request(base + path);
            if (r.status !== 200) return unknown(`GitHub answered ${r.status}`);
            return { value: read(r.body as Json), source: "api" };
        } catch {
            return unknown("GitHub did not answer as expected"); // the message could hold a URL or a credential
        }
    };
    /** Every page of a list. */
    const all = <T>(path: string, key: string, read: (x: Json) => T): Promise<Fact<T[]>> =>
        get(`${path}?per_page=100`, (first) => first).then(async (first) => {
            if (first.source === "unknown") return first;
            const items: Json[] = first.value?.[key];
            if (!Array.isArray(items)) return unknown("GitHub did not answer as expected");
            const total = Number(first.value.total_count);
            for (let page = 2; items.length < total; page++) {
                const next = await get(`${path}?per_page=100&page=${page}`, (b) => b[key] as Json[]);
                if (next.source === "unknown") return next;
                if (!next.value.length) break;
                items.push(...next.value);
            }
            try {
                return { value: items.map(read), source: "api" as const };
            } catch {
                return unknown("GitHub did not answer as expected");
            }
        });
    const needsRights = unknown("needs rights on the repository");

    const repo = await request(base);
    if (repo.status !== 200)
        throw new Error(
            `cannot read ${repository} on GitHub: HTTP ${repo.status}` +
                (repo.status === 404 ? " (it does not exist, or it is private and the token may not see it)" : "")
        );
    const visibility = String((repo.body as Json).visibility ?? ((repo.body as Json).private ? "private" : "public"));
    const [environments, workflows, eventPolicy, actions, token, fork] = await Promise.all([
        all("/environments", "environments", environment),
        all("/actions/workflows", "workflows", (w) => ({ path: String(w.path), state: String(w.state) })),
        admin ? all("/actions/policies", "policies", (p) => p).then(policy) : needsRights,
        admin ? get("/actions/permissions", (b) => b.sha_pinning_required as unknown) : needsRights,
        admin ? get("/actions/permissions/workflow", (b) => b) : needsRights,
        admin
            ? get("/actions/permissions/fork-pr-contributor-approval", (b) => String(b.approval_policy))
            : needsRights,
    ]);
    const defaultBranch = await protection(get, String((repo.body as Json).default_branch ?? ""));
    // Runs answer the question only where GitHub's default applies, and only when the policies did not.
    const targetRuns: RepositorySettings["targetRuns"] =
        !githubCom || visibility !== "public"
            ? unknown("GitHub's default for pull_request_target does not apply")
            : eventPolicy.source === "unknown" || eventPolicy.value.partial
              ? await get(
                    `/actions/runs?event=pull_request_target&created=${encodeURIComponent(`>=${ENFORCED_SINCE}`)}&per_page=100`,
                    runs
                )
              : unknown("not needed: the policies are known");
    const pick = <A, B>(f: Fact<A>, read: (a: A) => B | undefined): Fact<B> => {
        if (f.source === "unknown") return f;
        const value = read(f.value);
        return value === undefined ? unknown("not in GitHub's answer") : { value, source: f.source };
    };
    const bool = (x: unknown) => (typeof x === "boolean" ? x : undefined);
    return {
        version: SETTINGS_VERSION,
        repository,
        githubCom,
        checkedAt: now.toISOString(),
        visibility: { value: visibility, source: "api" },
        environments,
        workflows,
        eventPolicy,
        targetRuns,
        defaultTokenPermissions: pick(token, (b) => b.default_workflow_permissions as string | undefined),
        actionsCanApprovePullRequests: pick(token, (b) => bool(b.can_approve_pull_request_reviews)),
        forkPullRequestApproval: fork,
        shaPinningRequired: pick(actions, bool),
        defaultBranch,
    };
}

/** Rulesets say what they require to everybody who sees the repository. Of classic protection only its presence and its
 * checks are public, so with it the reviews are not known, unless a ruleset requires some anyway. */
async function protection(
    get: <T>(path: string, read: (body: Json) => T) => Promise<Fact<T>>,
    name: string
): Promise<Fact<BranchProtection>> {
    const at = encodeURIComponent(name);
    const [rules, classic] = await Promise.all([
        get(`/rules/branches/${at}?per_page=100`, (b) => (b as unknown as Json[]).map((r) => r)),
        get(`/branches/${at}`, (b) => ({
            enabled: b.protection?.enabled as unknown,
            checks: b.protection?.required_status_checks?.checks?.length > 0,
        })),
    ]);
    if (rules.source === "unknown") return rules;
    if (classic.source === "unknown") return classic;
    const pulls = rules.value.filter((r) => r.type === "pull_request");
    const reviews = Math.max(0, ...pulls.map((r) => Number(r.parameters?.required_approving_review_count ?? 0)));
    if (classic.value.enabled !== false && !reviews)
        return { value: null, source: "unknown", reason: "classic branch protection does not say what it requires" };
    return {
        value: {
            name,
            pullRequest: pulls.length > 0,
            reviews,
            checks: classic.value.checks || rules.value.some((r) => r.type === "required_status_checks"),
        },
        source: "api",
    };
}

function environment(e: Json): EnvironmentSettings {
    const rules: Json[] = e.protection_rules ?? [];
    const reviewers = rules.find((r) => r.type === "required_reviewers");
    const known = ["required_reviewers", "wait_timer", "branch_policy"];
    return {
        name: String(e.name),
        reviewers: reviewers?.reviewers?.length ?? 0,
        preventSelfReview: reviewers?.prevent_self_review === true,
        adminsCanBypass: e.can_admins_bypass !== false,
        waitMinutes: Number(rules.find((r) => r.type === "wait_timer")?.wait_timer ?? 0),
        customRules: rules.filter((r) => !known.includes(r.type)).length,
        branches: !e.deployment_branch_policy
            ? "all"
            : e.deployment_branch_policy.protected_branches
              ? "protected"
              : "custom",
    };
}

/** What the active policies together allow: each has to allow an event. */
function policy(f: Fact<Json[]>): RepositorySettings["eventPolicy"] {
    if (f.source === "unknown") return f;
    let events: string[] | null = null;
    let partial = false;
    for (const p of f.value) {
        if (p.enforcement !== "active") continue;
        for (const r of (p.rules ?? []) as Json[]) {
            if (r.type !== "restrict_action_events") continue;
            const allowed: unknown = r.parameters?.allowed_events;
            // The list holds the policies of this repository, so only a condition on workflow files narrows one.
            if (p.conditions?.workflow_path || !Array.isArray(allowed)) partial = true;
            else events = (events ?? allowed.map(String)).filter((x) => allowed.includes(x));
        }
    }
    return { value: { events, partial }, source: f.source };
}

/** Refused runs end as `startup_failure`, without a job. Any other outcome was executed. */
function runs(b: Json) {
    const executed = new Set<string>();
    const notStarted = new Set<string>();
    for (const r of b.workflow_runs as Json[])
        (r.conclusion === "startup_failure" ? notStarted : executed).add(String(r.path).replace(/@.*$/, ""));
    return { executed: [...executed].sort(), notStarted: [...notStarted].sort() };
}

/** Check a document read from a file. */
export function parseSettings(text: string): RepositorySettings {
    let d: Json;
    try {
        d = JSON.parse(text);
    } catch {
        throw new Error("the settings are not JSON");
    }
    if (d?.version !== SETTINGS_VERSION)
        throw new Error(`the settings have version ${d?.version}; this espyal reads version ${SETTINGS_VERSION}`);
    const strings = (x: unknown) => Array.isArray(x) && x.every((y) => typeof y === "string");
    const text1 = (x: unknown) => typeof x === "string";
    const flag = (x: unknown) => typeof x === "boolean";
    const facts: Record<string, (v: any) => boolean> = /* eslint-disable-line @typescript-eslint/no-explicit-any */ {
        visibility: text1,
        environments: (v) =>
            Array.isArray(v) &&
            v.every(
                (e) =>
                    text1(e?.name) &&
                    [e.reviewers, e.waitMinutes, e.customRules].every(Number.isInteger) &&
                    [e.preventSelfReview, e.adminsCanBypass].every(flag) &&
                    ["all", "protected", "custom"].includes(e.branches)
            ),
        workflows: (v) => Array.isArray(v) && v.every((w) => text1(w?.path) && text1(w.state)),
        eventPolicy: (v) => flag(v?.partial) && (v.events === null || strings(v.events)),
        targetRuns: (v) => strings(v?.executed) && strings(v.notStarted),
        defaultTokenPermissions: text1,
        actionsCanApprovePullRequests: flag,
        forkPullRequestApproval: text1,
        shaPinningRequired: flag,
        defaultBranch: (v) =>
            text1(v?.name) && [v.pullRequest, v.checks].every(flag) && Number.isInteger(v.reviews) && v.reviews >= 0,
    };
    const bad = [
        ...(text1(d.repository) && isRepositoryName(d.repository) ? [] : ["repository"]),
        ...(flag(d.githubCom) ? [] : ["githubCom"]),
        ...(text1(d.checkedAt) && !Number.isNaN(Date.parse(d.checkedAt)) ? [] : ["checkedAt"]),
        ...Object.entries(facts)
            .filter(([k, ok]) => {
                const f = d[k];
                if (f === undefined && k === "defaultBranch") return false;
                return f?.source === "unknown"
                    ? f.value !== null || !text1(f.reason)
                    : !["api", "observed"].includes(f?.source) || !ok(f.value);
            })
            .map(([k]) => k),
    ];
    if (bad.length) throw new Error(`the settings are not valid: ${bad.join(", ")}`);
    return d as RepositorySettings;
}

export type EventState = { allowed: "yes" | "no" | "unknown"; source: string; detail: string };

/** Whether `event` can start the workflow at `path`. */
export function eventState(s: RepositorySettings, event: string, path: string): EventState {
    const w = s.workflows.value?.find((x) => x.path === path);
    if (w && w.state !== "active")
        return { allowed: "no", source: s.workflows.source, detail: `the workflow is switched off (${w.state})` };
    const p = s.eventPolicy.value;
    if (p?.events && !p.events.includes(event))
        return { allowed: "no", source: "api", detail: `an Actions policy does not allow ${event}` };
    if (event !== "pull_request_target" || !s.githubCom || s.visibility.value !== "public")
        return p && !p.partial
            ? { allowed: "yes", source: "api", detail: "no Actions policy prevents it" }
            : { allowed: "unknown", source: "unknown", detail: "the Actions policies are not known" };
    if (p && !p.partial)
        return p.events
            ? { allowed: "yes", source: "api", detail: "an Actions policy allows it" }
            : {
                  allowed: "no",
                  source: "api",
                  detail: "GitHub blocks pull_request_target in public repositories, and no Actions policy allows it",
              };
    const runs = s.targetRuns.value;
    if (runs?.executed.includes(path))
        return { allowed: "yes", source: "observed", detail: "recent runs of this workflow were executed" };
    // A broken workflow file fails to start as well: another workflow that runs means the event is not blocked for all.
    if (runs?.notStarted.includes(path) && !runs.executed.length)
        return {
            allowed: "no",
            source: "observed",
            detail: `GitHub blocks pull_request_target in public repositories by default, and has started no such run here since ${ENFORCED_SINCE}`,
        };
    return {
        allowed: "unknown",
        source: "unknown",
        detail: "GitHub blocks pull_request_target in public repositories unless an Actions policy allows it; whether one does is not known",
    };
}

/** The API to ask: `GITHUB_API_URL` (set in GitHub Actions, and for GitHub Enterprise Server), else github.com's. */
export function githubApi(env: NodeJS.ProcessEnv = process.env) {
    const url = new URL(env.GITHUB_API_URL || "https://api.github.com");
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))
        throw new Error("GITHUB_API_URL must be an https address: a token is sent to it");
    const githubCom = url.hostname === "api.github.com";
    return { url: url.href.replace(/\/$/, ""), githubCom, host: githubCom ? "github.com" : url.hostname };
}

/** A `GithubRequest` over `fetch`. The token goes only to the API's host: fetch drops it when a redirect leaves it. */
export function githubRequest(url: string, token?: string, fetch = globalThis.fetch): GithubRequest {
    return async (path) => {
        let r: Response;
        try {
            r = await fetch(url + path, {
                headers: {
                    accept: "application/vnd.github+json",
                    "user-agent": "espyal",
                    ...(token && { authorization: `Bearer ${token}` }),
                },
                signal: AbortSignal.timeout(30_000),
            });
        } catch {
            throw new Error(`cannot reach ${new URL(url).host}`);
        }
        const text = await r.text();
        return { status: r.status, body: r.ok ? JSON.parse(text) : null };
    };
}

/** The repository that `dir`'s `origin` remote names on `host`, or null. Read from the file: git is not run. */
export function originRepository(dir: string, host: string): string | null {
    let config: string;
    try {
        config = readFileSync(join(dir, ".git", "config"), "utf8");
    } catch {
        return null;
    }
    const section = /^\[remote "origin"\]\s*$([^[]*)/m.exec(config)?.[1] ?? "";
    const url = /^\s*url\s*=\s*(\S+)\s*$/m.exec(section)?.[1] ?? "";
    const m = /^(?:https?:\/\/(?:[^@/]*@)?|ssh:\/\/git@|git@)([^/:]+)(?::\d+(?=\/))?[/:](.+?)(?:\.git)?\/?$/.exec(url);
    return m && m[1].toLowerCase() === host.toLowerCase() && isRepositoryName(m[2]) ? m[2] : null;
}
