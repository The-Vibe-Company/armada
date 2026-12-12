import { expect, test } from "bun:test";
import { readClaudeBaseline } from "../src/claude-resume-usage.ts";
import { baseline } from "./fixtures/claude-resume-recorded.json";

const session = baseline.sessionId;
const block = 64 * 1024;

test("a recent Claude baseline needs only the final block of a long transcript", () => {
  const end = Buffer.from(`\n${JSON.stringify(baseline)}\n`);
  const size = 32 * 1024 * 1024;
  const calls: number[] = [];
  const result = readClaudeBaseline(session, size, (start, buffer) => {
    calls.push(start);
    buffer.fill(32);
    end.copy(buffer, buffer.length - end.length);
    return buffer.length;
  });
  expect(result?.totalCostUSD).toBe(baseline.totalCostUSD);
  expect(calls).toEqual([size - block]);
});

function parse(history: string) {
  const bytes = Buffer.from(history);
  return readClaudeBaseline(session, bytes.length, (start, buffer) =>
    bytes.copy(buffer, 0, start, start + buffer.length),
  );
}

test("the last valid matching Claude row wins despite malformed or unrelated newer rows", () => {
  const history = [
    JSON.stringify({ ...baseline, totalCostUSD: 0 }),
    "\0\0" + JSON.stringify(baseline),
    JSON.stringify({ ...baseline, totalCostUSD: -1 }),
    JSON.stringify({ ...baseline, sessionId: "other", totalCostUSD: 3 }),
    "{",
  ];
  expect(parse(history.join("\r\n"))?.totalCostUSD).toBe(baseline.totalCostUSD);
});

test("reassembles a first row spanning several blocks before decoding split UTF-8", () => {
  const model = "模型";
  const history = JSON.stringify({ ...baseline, modelUsage: { [model]: Object.values(baseline.modelUsage)[0] } });
  const split = Buffer.byteLength(history.slice(0, history.indexOf(model))) + 1;
  const padding = 2 * block - (Buffer.byteLength(history) - split);
  expect(parse(history + " ".repeat(padding))?.modelUsage[model]?.inputTokens).toBe(12);
});

test("a short read or oversized Claude transcript cannot produce a partial baseline", () => {
  const row = Buffer.from(JSON.stringify(baseline));
  expect(readClaudeBaseline(session, row.length + 1, (_, buffer) => row.copy(buffer))).toBeNull();
  expect(
    readClaudeBaseline(session, 32 * 1024 * 1024 + 1, () => {
      throw Error("unexpected read");
    }),
  ).toBeNull();
});
