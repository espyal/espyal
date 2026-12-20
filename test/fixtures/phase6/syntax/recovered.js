// Errors Babel recovers from (the AST is still produced). Inert fixture.
let dup = 1;
let dup = 2;
const missing;
function ok() {
    return dup;
}
