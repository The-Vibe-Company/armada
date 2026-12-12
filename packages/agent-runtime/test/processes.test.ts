import { expect, test } from "bun:test";
import { groupState, journalGroupState } from "../src/processes.ts";

const identity = (group: number) => ({ group, boot: "same", start: "birth" });
const member = (group: number, state = "S") => ({ group, state, start: "birth" });
const source = {
  linux: true,
  boot: () => "same",
  probe: (_pid: number, _signal: 0) => {},
  names: () => ["self", "43"],
  stat: (pid: number) => (pid === 43 ? member(13) : undefined),
};

test("a missing group needs only a fresh signal-zero query for its group ID", () => {
  const calls: number[][] = [];
  const host = {
    ...source,
    probe(pid: number, signal: 0) {
      calls.push([pid, signal]);
      throw Object.assign(Error(), { code: "ESRCH" });
    },
    names: () => {
      throw Error("unexpected_process_scan");
    },
  };
  expect(journalGroupState(43, identity(13), host)).toBe("gone");
  expect(journalGroupState(43, undefined, host)).toBe("gone");
  expect(calls).toEqual([
    [-13, 0],
    [-43, 0],
  ]);
});

test("a group that forks during an earlier lookup remains visible to the next record", () => {
  let visible = ["201"];
  const host = {
    ...source,
    names: () => visible,
    stat(pid: number) {
      if (pid === 201) visible = ["202"];
      if (pid === 202) return member(200);
      return undefined;
    },
  };
  expect(journalGroupState(100, identity(100), host)).toBe("gone");
  expect(journalGroupState(200, identity(200), host)).toBe("live");
});

test("permission or implementation errors retain fresh descendant, boot and leader checks", () => {
  for (const code of ["EPERM", "EINVAL", "ENOSYS"]) {
    const host = {
      ...source,
      probe() {
        throw Object.assign(Error(), { code });
      },
    };
    expect(journalGroupState(13, identity(13), host)).toBe("live");
    expect(journalGroupState(13, undefined, host)).toBe("unverifiable");
    expect(journalGroupState(13, { ...identity(13), boot: "old" }, host)).toBe("gone");
    expect(journalGroupState(43, { ...identity(13), start: "reused" }, host)).toBe("unverifiable");
    expect(() =>
      journalGroupState(13, undefined, {
        ...host,
        names() {
          throw Error("inventory_unavailable");
        },
      }),
    ).toThrow("inventory_unavailable");
  }
});

test("positive probes still ignore dead members and reject unverified identity", () => {
  expect(journalGroupState(13, undefined, source)).toBe("unverifiable");
  for (const state of ["Z", "X"]) {
    expect(journalGroupState(13, identity(13), { ...source, stat: () => member(13, state) })).toBe("gone");
  }
});

test("special or malformed IDs, non-Linux hosts and signal decisions skip the probe", () => {
  let probes = 0;
  const host = {
    ...source,
    probe: () => {
      probes++;
    },
  };
  for (const group of [-2, -1, 0, 1, 1.5, 0x80000000, Number.NaN]) {
    expect(journalGroupState(43, identity(group), host)).toBe("gone");
  }
  expect(journalGroupState(13, identity(13), { ...host, linux: false })).toBe("live");
  expect(groupState(13, identity(13), host)).toBe("live");
  expect(probes).toBe(0);
});
