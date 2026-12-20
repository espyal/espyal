// Inert fixture (parsed, never executed): ESM exports of every form.
export const greeting = "hello";
export function shout(s) {
    return s.toUpperCase();
}
export default function (x) {
    return x;
}
export { shout as yell };
export * from "./more.mjs";
