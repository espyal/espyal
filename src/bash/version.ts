// The shell parser's name and version, read from its package.json: importing this does not load the parser's WASM.
import { createRequire } from "node:module";

export const SHELL_PARSER = `sh-syntax ${createRequire(import.meta.url)("sh-syntax/package.json").version}`;
