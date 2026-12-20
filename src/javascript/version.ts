// The JavaScript parser's name and version, read from its package.json: importing this does not load the parser.
import { createRequire } from "node:module";

export const JS_PARSER = `@babel/parser ${createRequire(import.meta.url)("@babel/parser/package.json").version}`;
