import fs from "node:fs";
import { getInput, setOutput } from "@actions/core";

const v = getInput("v");
fs.writeFileSync("wrapped.txt", v);
setOutput("w", `${v}:${process.env.CALLER_ENV}`);
