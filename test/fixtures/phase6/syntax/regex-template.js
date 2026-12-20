// Regular expressions and template literals. Inert fixture.
const re = /(?<year>\d{4})-(?<month>\d{2})/gu;
const v = /[\p{L}--[a-z]]/v;
const who = "world";
const plain = `hello ${who}!`;
const nested = `a${`b${who}c`}d`;
const tagged = String.raw`C:\temp\${who}`;
const lines = `line1
line2`;
const division = 10 / 2 / 1;
module.exports = { re, v, plain, nested, tagged, lines, division };
