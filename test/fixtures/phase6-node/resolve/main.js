// Inert fixture (parsed, never executed): CommonJS resolution over the repository snapshot.
const util = require("./lib/util");
const lib = require("./lib");
const data = require("./data.json");
const probed = require("./data");
const pkg = require("./pkg");
const external = require("lodash");
const outside = require("../outside.js");
const fs = require("fs");
const local = require("local-lib");
const self = require("fixture-root/util");
module.exports = { util, lib, data, probed, pkg, external, outside, fs, local, self };
