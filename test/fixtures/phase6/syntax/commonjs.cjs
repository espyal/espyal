"use strict";
/* CommonJS module. Inert fixture, never executed. */
const fs = require("fs");
const { join } = require("node:path");

function load(file) {
    return fs.readFileSync(join(__dirname, file), "utf8");
}

module.exports = { load };
exports.version = 1;
