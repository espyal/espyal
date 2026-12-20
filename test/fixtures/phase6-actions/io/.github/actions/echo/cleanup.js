import * as core from "@actions/core";

core.exportVariable("POSTED", core.getState("started"));
