import * as core from "@actions/core";

const v = core.getInput("v");
core.setOutput("x", v);
core.setOutput("undeclared", process.env.INPUT_EXTRA);
core.saveState("started", v);
console.log(process.env.INPUT_LOOSE, process.argv[2]);
