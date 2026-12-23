import { expect, test } from "bun:test";
import { orphanSweep } from "../src/orphans.ts";

function childTable() {
  const exits = new Map<number, string>();
  const collected: number[] = [];
  const sweep = orphanSweep({
    children: () => [7, ...exits.keys()],
    uncollectedExitStart: (pid) => exits.get(pid),
    collect(pid) {
      collected.push(pid);
      exits.delete(pid);
    },
  });
  return { exits, collected, sweep };
}

test("an exit nobody collected between two sweeps is an orphan's; running children are left alone", () => {
  const { exits, collected, sweep } = childTable();
  exits.set(42, "100").set(43, "101");
  sweep();
  expect(collected).toEqual([]);
  sweep();
  expect(collected).toEqual([42, 43]);
  sweep();
  expect(collected).toEqual([42, 43]);
});

test("the exit of a spawned child stays with its owner, even when its PID is reused", () => {
  const { exits, collected, sweep } = childTable();
  exits.set(42, "100");
  sweep();
  exits.delete(42);
  sweep();
  exits.set(42, "200");
  sweep();
  exits.set(42, "300");
  sweep();
  expect(collected).toEqual([]);
});
