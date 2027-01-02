import { test as all } from 'bun:test';

/** `2/8`: this process has every eighth test of its file, from the second on. Without it, all of them. */
const [nth, of] = (process.env.GBRAIN_TEST_PART ?? '1/1').split('/').map(Number) as [number, number];
let seen = 0;
const isHere = () => seen++ % of === nth - 1;

/** `test` for a file whose tests each make their own brain, so that several processes can share them. */
export const test = Object.assign(
  (...args: Parameters<typeof all>) => { if (isHere()) all(...args); },
  {
    each: (rows: string[]) => (name: string, run: (row: string) => unknown, ms?: number) => { if (isHere()) all.each(rows)(name, run as never, ms); },
  },
);
