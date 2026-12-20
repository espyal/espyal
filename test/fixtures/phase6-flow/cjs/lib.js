// Inert fixture (parsed, never executed): CommonJS exports through exports.x and module.exports.x.
const PREFIX = "p:";
function wrap(v) {
    return PREFIX + v;
}
exports.wrap = wrap;
module.exports.name = "lib";
