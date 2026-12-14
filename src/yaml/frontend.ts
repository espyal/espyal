// YAML frontend: the native AST of eemeli/yaml (Document, YAMLMap, YAMLSeq, Pair, Scalar, Alias), node for node, as
// graph rows. Nothing is converted to JS objects: scalars keep their raw source, collections their order and style.
import { isAlias, isMap, isPair, isScalar, isSeq, parseAllDocuments, type Document, type Node, type Pair } from "yaml";
import { locator, type Graph } from "../graph.js";
import { nodeId } from "../schema.js";

export const LANGUAGE = "yaml";

/** `documents`: Document node ids in order; `errorDocs`: indexes of documents with parse errors. */
export type YamlFileResult = { documents: string[]; errorDocs: Set<number>; diagnostics: number };

/** Parse `text` (the file at repository-relative `path`) into `g`, under the File node `fileId`. */
export function ingestYaml(g: Graph, fileId: string, path: string, text: string): YamlFileResult {
    const docs = parseAllDocuments(text, { prettyErrors: false });
    // parseAllDocuments returns an EmptyStream (an array) or Document[]; both iterate as documents.
    const loc = locator(text);
    const ast = (
        type: string,
        path_: string,
        start: number,
        end: number,
        extra: { name?: string | null; value?: string | null; props?: Record<string, unknown> }
    ) =>
        g.addNode({
            id: nodeId(type, LANGUAGE, path, path_),
            layer: "ast",
            language: LANGUAGE,
            type,
            file: path,
            loc: loc(start, end),
            ...extra,
        });

    let diagnostics = 0;
    const diagnose = (
        docIdx: number,
        severity: "error" | "warning",
        code: string,
        message: string,
        start: number,
        end: number
    ) => {
        const id = g.addNode({
            id: nodeId("Diagnostic", LANGUAGE, path, docIdx, diagnostics),
            layer: "diagnostic",
            language: LANGUAGE,
            type: "Diagnostic",
            file: path,
            loc: loc(start, end),
            name: code,
            value: message,
            props: { severity, document: docIdx },
        });
        g.addEdge("CONTAINS", fileId, id, { idx: diagnostics++ });
    };

    const documents: string[] = [];
    const errorDocs = new Set<number>();
    [...docs].forEach((doc: Document.Parsed, d) => {
        const [ds, , de] = doc.range;
        const docId = ast("Document", `${d}`, ds, de, {
            props: { index: d, explicitStart: doc.directives.docStart ? true : undefined },
        });
        documents.push(docId);
        g.addEdge("CONTAINS", fileId, docId, { idx: d });
        if (doc.errors.length) errorDocs.add(d);
        for (const e of doc.errors) diagnose(d, "error", e.code, firstLine(e.message), e.pos[0], e.pos[1]);
        for (const e of doc.warnings) diagnose(d, "warning", e.code, firstLine(e.message), e.pos[0], e.pos[1]);

        // Anchored nodes by object, for REFERS_TO. An alias can only refer to an anchor before it, so a pre-order
        // walk in source order has always seen its target.
        const ids = new Map<Node, string>();
        const visit = (n: Node | Pair | null, p: string, parent: string, key: string, idx: number) => {
            if (n === null || n === undefined) return; // an absent key or value (`? a` has no value node)
            let id: string;
            if (isPair(n)) {
                const k = n.key as Node | null;
                const v = n.value as Node | null;
                const start = (k ?? v)?.range?.[0] ?? doc.range[0];
                const end = (v ?? k)?.range?.[1] ?? start;
                id = ast("Pair", p, start, end, { name: isScalar(k) ? scalarText(k.value) : null });
                g.addEdge("SON", parent, id, { key, idx });
                visit(k, `${p}/k`, id, "key", -1);
                visit(v, `${p}/v`, id, "value", -1);
                if (k) g.addEdge("HAS_KEY", id, ids.get(k)!);
                if (v) g.addEdge("HAS_VALUE", id, ids.get(v)!);
                return;
            }
            const [start, end] = n.range ?? [0, 0];
            const common = { anchor: n.anchor, tag: n.tag };
            if (isScalar(n)) {
                id = ast("Scalar", p, start, end, {
                    value: scalarText(n.value),
                    props: {
                        ...common,
                        scalarType: n.type,
                        valueType: n.value === null ? "null" : typeof n.value,
                        raw: text.slice(start, end),
                    },
                });
            } else if (isAlias(n)) {
                id = ast("Alias", p, start, end, { name: n.source });
            } else if (isMap(n) || isSeq(n)) {
                id = ast(isMap(n) ? "YAMLMap" : "YAMLSeq", p, start, end, {
                    props: { ...common, flow: n.flow ? true : undefined },
                });
            } else throw new Error(`espyal: unknown YAML node at ${path}:${start}`);
            ids.set(n, id);
            g.addEdge("SON", parent, id, { key, idx });
            if (isMap(n) || isSeq(n))
                (n.items as (Node | Pair)[]).forEach((item, i) => visit(item, `${p}/${i}`, id, "items", i));
            if (isAlias(n)) {
                const target = n.resolve(doc);
                if (target && ids.has(target)) g.addEdge("REFERS_TO", id, ids.get(target)!);
                else {
                    const ref = g.addNode({
                        id: nodeId("UnresolvedReference", LANGUAGE, path, p),
                        layer: "reference",
                        language: LANGUAGE,
                        type: "UnresolvedReference",
                        file: path,
                        loc: loc(start, end),
                        name: n.source,
                        props: { kind: "alias", reason: "no preceding anchor in this document" },
                    });
                    g.addEdge("REFERS_TO", id, ref);
                    errorDocs.add(d);
                    diagnose(d, "error", "UNRESOLVED_ALIAS", `Alias *${n.source} has no anchor`, start, end);
                }
            }
        };
        visit(doc.contents as Node | null, `${d}/c`, docId, "contents", -1);
    });
    return { documents, errorDocs, diagnostics };
}

const firstLine = (s: string) => s.split("\n")[0];

/** A parsed scalar value as a string column; null stays null. */
export const scalarText = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
