// async/await, generators, async generators and for-await. Inert fixture.
async function fetchAll(list) {
    const out = [];
    for await (const x of list) out.push(await x);
    return out;
}
function* ids(n) {
    for (let i = 0; i < n; i++) yield i;
    yield* [n];
}
async function* stream() {
    yield await Promise.resolve(1);
}
const arrow = async (x) => await x;
module.exports = { fetchAll, ids, stream, arrow };
