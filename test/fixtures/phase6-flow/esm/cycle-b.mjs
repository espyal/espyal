import { a, useB } from "./cycle-a.mjs";
export const b = a + "b";
export const c = useB();
