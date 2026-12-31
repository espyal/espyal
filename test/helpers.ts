// Test helpers: build fixture graphs in memory and look nodes up by type, name and relationship.
import { buildGraph, generate } from "../src/generate.js";
import type { Graph } from "../src/graph.js";
import type { NodeRow, Rel } from "../src/schema.js";

export const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;

export function repo() {
    const r = generate(`${FIXTURES}repo`);
    return { ...r, h: helpers(r.graph, r.sources) };
}

/** A one-file graph from inline YAML text. */
export function single(text: string, path = "input.yml") {
    const sources = [{ path, text }];
    const r = buildGraph(sources, "inline");
    return { ...r, sources, h: helpers(r.graph, sources) };
}

export function helpers(g: Graph, sources: { path: string; text: string }[]) {
    const all = (type: string, where: Partial<NodeRow> = {}) =>
        [...g.nodes.values()].filter(
            (n) => n.type === type && Object.entries(where).every(([k, v]) => n[k as keyof NodeRow] === v)
        );
    const one = (type: string, where: Partial<NodeRow> = {}) => {
        const r = all(type, where);
        if (r.length !== 1) throw new Error(`expected one ${type} ${JSON.stringify(where)}, got ${r.length}`);
        return r[0];
    };
    const out = (id: string, rel: Rel) => g.out(id, rel).map((e) => g.node(e.to));
    const into = (id: string, rel: Rel) =>
        g.edges.filter((e) => e.rel === rel && e.to === id).map((e) => g.node(e.from));
    const code = (n: NodeRow) => sources.find((s) => s.path === n.file)!.text.slice(n.startOffset!, n.endOffset!);
    const props = (n: NodeRow) => (n.props ? JSON.parse(n.props) : {});
    return { all, one, out, into, code, props };
}

const SHELL_PARTS = [
    "Lit",
    "SglQuoted",
    "DblQuoted",
    "ParamExp",
    "CmdSubst",
    "ProcSubst",
    "ArithmExp",
    "ExtGlob",
    "BraceExp",
];
const SHELL_ARITH = ["BinaryArithm", "UnaryArithm", "ParenArithm"];
const JS_EXPRESSIONS = [
    "Identifier",
    "TemplateLiteral",
    "BinaryExpression",
    "LogicalExpression",
    "ConditionalExpression",
    "UnaryExpression",
    "UpdateExpression",
    "AssignmentExpression",
    "SequenceExpression",
    "AwaitExpression",
    "ObjectExpression",
    "ArrayExpression",
    "MemberExpression",
    "OptionalMemberExpression",
    "CallExpression",
    "OptionalCallExpression",
    "NewExpression",
    "TaggedTemplateExpression",
    "ImportExpression",
    "VariableDeclarator",
    "ImportSpecifier",
    "ImportDefaultSpecifier",
    "ImportNamespaceSpecifier",
].map((t) => `ast:${t}`);
const JS_FROM = [
    ...JS_EXPRESSIONS,
    ...["StringLiteral", "NumericLiteral", "BooleanLiteral", "NullLiteral", "RegExpLiteral", "BigIntLiteral"].map(
        (t) => `ast:${t}`
    ),
    ...["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration", "ObjectMethod"].map((t) => `ast:${t}`),
    ...["ClassExpression", "ClassDeclaration", "ThisExpression", "MetaProperty", "YieldExpression", "Super"].map(
        (t) => `ast:${t}`
    ),
    ...["Parameter", "Variable", "Export"].map((t) => `semantic:${t}`),
    "synthetic:Global",
    "reference:UnresolvedReference",
    "reference:ExternalReference",
];
const JS_TO = [...JS_EXPRESSIONS, ...["Parameter", "Variable", "Export", "OpaqueCall"].map((t) => `semantic:${t}`)];
const JS_NODE_FROM = [
    ...["ProcessArgument", "EnvironmentEntry", "StandardStream", "FileRead"].map((t) => `semantic:${t}`),
    "repository:File",
];
const JS_NODE_TO = ["StandardStream", "FileWrite", "FileRead", "ChildProcess"].map((t) => `semantic:${t}`);
/** Every (from layer:type -> to layer:type) a FLOWS_TO edge may connect. */
export const ALLOWED = [
    // expression AST and expression results
    ...["ContextAccess", "IndexAccess", "Literal", "FunctionCall", "Unary", "Binary", "Logical", "Grouping"].flatMap(
        (a) =>
            ["IndexAccess", "FunctionCall", "Unary", "Binary", "Logical", "Grouping"]
                .map((b) => `ast:${a} -> ast:${b}`)
                .concat(`ast:${a} -> semantic:Expression`)
    ),
    ...["EnvVar", "Output", "Argument", "DefaultValue", "MatrixVariable", "Condition", "Script"].map(
        (x) => `semantic:Expression -> semantic:${x}`
    ),
    "semantic:Expression -> semantic:Interpolation",
    // declarations into references
    ...["EnvVar", "Input", "Output", "CallOutput", "MatrixVariable", "ImplicitInput"].flatMap((x) =>
        ["ContextAccess", "IndexAccess"].map((r) => `semantic:${x} -> ast:${r}`)
    ),
    ...["Secret", "Variable", "ContextProperty", "Context"].flatMap((x) =>
        ["ContextAccess", "IndexAccess"].map((r) => `synthetic:${x} -> ast:${r}`)
    ),
    // invocations
    "semantic:Argument -> semantic:Input",
    "semantic:Argument -> reference:ExternalReference",
    "semantic:DefaultValue -> semantic:Input",
    "semantic:Output -> semantic:CallOutput",
    "reference:ExternalReference -> semantic:CallOutput",
    "reference:ExternalReference -> reference:ExternalReference", // Phase 7: a summary's input -> output transfer
    ...["EnvVar", "MatrixVariable", "ImplicitInput", "Input"].map((x) => `semantic:${x} -> semantic:ImplicitInput`),
    "synthetic:Secret -> semantic:ImplicitInput",
    "synthetic:Secret -> semantic:Input",
    "semantic:Input -> semantic:Input",
    "semantic:ImplicitInput -> semantic:Input",
    // process environment
    "semantic:EnvVar -> semantic:EnvironmentEntry",
    "semantic:ImplicitInput -> semantic:EnvironmentEntry",
    // shell: word parts into words, operands into operations, values into their consumers
    ...SHELL_PARTS.flatMap((a) => ["Word", "DblQuoted"].map((b) => `ast:${a} -> ast:${b}`)),
    ...["Word", ...SHELL_ARITH].flatMap((a) =>
        [...SHELL_ARITH, "ArithmExp", "ArithmCmd", "CStyleLoop"].map((b) => `ast:${a} -> ast:${b}`)
    ),
    ...["Assign", "ArrayElem", "ParamExp", "WordIter", "TestClause", "CaseClause"].map((b) => `ast:Word -> ast:${b}`),
    "ast:ArrayElem -> ast:ArrayExpr",
    "ast:ArrayExpr -> ast:Assign",
    ...["Word", "Assign", ...SHELL_ARITH].map((a) => `ast:${a} -> semantic:ShellCommand`),
    // shell: definitions into reads, call bindings (arguments, caller values, assignments seen after the call)
    ...[...["Assign", "WordIter", "ParamExp", ...SHELL_ARITH].map((a) => `ast:${a}`), "semantic:StandardStream"]
        .concat(["CallOutput", "ImplicitInput", "ShellParameter"].map((a) => `semantic:${a}`))
        .flatMap((a) =>
            [
                "ast:ParamExp",
                "ast:Word",
                "semantic:ImplicitInput",
                "semantic:CallOutput",
                "semantic:EnvironmentEntry",
            ].map((b) => `${a} -> ${b}`)
        ),
    "semantic:ShellParameter -> ast:WordIter",
    // configured commands: a variable or parameter a tool puts into the command text, and the argument that sets it
    ...["semantic:ShellParameter", "semantic:EnvironmentEntry"].map((a) => `${a} -> semantic:Interpolation`),
    "ast:Word -> semantic:EnvironmentEntry",
    "semantic:FileRead -> semantic:FileWrite", // cp, mv
    "ast:Word -> semantic:ShellParameter",
    "semantic:ShellParameter -> semantic:ShellParameter", // `source f` without arguments: the caller's parameters
    // shell: streams and files
    ...["ast:Word", "semantic:FileRead", "semantic:StandardStream"].map((a) => `${a} -> semantic:StandardStream`),
    ...["semantic:FileWrite", "ast:CmdSubst", "ast:ProcSubst"].map((b) => `semantic:StandardStream -> ${b}`),
    "ast:Word -> semantic:FileWrite",
    "ast:Word -> semantic:FileRead",
    // YAML to shell: interpolations into the covering word part, the environment and runner into free reads
    ...[...SHELL_PARTS, "Word"].map((b) => `semantic:Interpolation -> ast:${b}`),
    ...["semantic:EnvironmentEntry", "synthetic:RunnerVariable"].flatMap((a) =>
        ["ast:ParamExp", "ast:Word", "semantic:ImplicitInput", "semantic:EnvironmentEntry"].map((b) => `${a} -> ${b}`)
    ),
    // Phase 5 runner state: written values into runner-file records (versions, step outputs), versions into reads
    ...[...SHELL_PARTS.map((a) => `ast:${a}`), "ast:Word", "semantic:StandardStream", "semantic:FileWrite"].flatMap(
        (a) => ["state:ResourceVersion", "semantic:CallOutput"].map((b) => `${a} -> ${b}`)
    ),
    ...["ast:ParamExp", "ast:Word", "semantic:ImplicitInput", "semantic:EnvironmentEntry"]
        .concat(["ContextAccess", "IndexAccess"].map((r) => `ast:${r}`))
        .map((b) => `state:ResourceVersion -> ${b}`),
    // Phase 5 part B: files (a write into its version, an append's earlier content into it, a version into a FileRead)
    "state:ResourceVersion -> state:ResourceVersion",
    "state:ResourceVersion -> semantic:FileRead",
    // Phase 6 JavaScript: operands into operations, definitions into reads, arguments / returns, modules, boundaries
    ...JS_FROM.flatMap((a) => JS_TO.map((b) => `${a} -> ${b}`)),
    // Phase 6 Node.js models: process inputs into reads, values into streams, files and child processes, JSON data
    ...JS_NODE_FROM.flatMap((a) => JS_TO.map((b) => `${a} -> ${b}`)),
    ...JS_FROM.flatMap((a) => JS_NODE_TO.map((b) => `${a} -> ${b}`)),
    ...["semantic:StandardStream", "semantic:FileRead"].map((a) => `${a} -> semantic:StandardStream`),
    // Phase 6 Bash -> JavaScript: words into argv, the environment and stdin into the program, its stdout back
    "ast:Word -> semantic:ProcessArgument",
    "semantic:StandardStream -> semantic:FileWrite",
    // Phase 6 JavaScript actions: inputs and undeclared `with:` keys into INPUT_ entries, written text into runner-file
    // records (versions, step outputs), the event payload into reads of it
    "semantic:Input -> semantic:EnvironmentEntry",
    "semantic:Argument -> semantic:EnvironmentEntry",
    ...JS_FROM.flatMap((a) => ["state:ResourceVersion", "semantic:CallOutput"].map((b) => `${a} -> ${b}`)),
    ...JS_FROM.map((a) => `${a} -> semantic:EnvironmentEntry`), // core.exportVariable: the process's own environment
    ...[...JS_TO, "semantic:FileRead"].map((b) => `synthetic:ContextProperty -> ${b}`),
    // Phase 7 actions/checkout: the token input into <path>/.git/config (CO4)
    "semantic:Argument -> state:ResourceVersion",
    // Phase 7 github-script: a `${{ }}` site's text into the string, template, name or regular expression it lands in
    ...["StringLiteral", "TemplateLiteral", "Identifier", "RegExpLiteral"].map(
        (b) => `semantic:Interpolation -> ast:${b}`
    ),
];
