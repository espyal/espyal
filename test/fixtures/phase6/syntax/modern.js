// Optional chaining, nullish coalescing, logical assignment, spread and destructuring. Inert fixture.
const cfg = { a: { b: [1, 2] } };
const first = cfg?.a?.b?.[0] ?? 0;
const call = cfg.fn?.(1);
let x = null;
x ??= 1;
x ||= 2;
x &&= 3;
const { a: { b: [, second] = [] } = {}, ...rest } = cfg;
const big = 1_000n ** 2n;
const merged = { ...cfg, first, second, rest, big, call, n: (x), m: 0x1f, e: 1e3 };
label: for (const k in merged) if (k) continue label;
