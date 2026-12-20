#!/usr/bin/env node
// line comment
/** JSDoc block
 * @param {string} s
 */
function f(s /* inline */) {
    return s; // trailing
}
f("x");
