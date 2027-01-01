import { expect, test } from "bun:test";
import { API_FAILURE_HELP, API_FAILURE_STATUS, launchFailureHelp } from "../src/api-failure.ts";
import { isServerFailureCode } from "../src/contract/failures.ts";

test("borrowed credit has fixed 422 guidance independent of credential and upstream diagnostics", () => {
  const code = "borrowed_credit_unsupported";
  const help =
    "Borrowed credits cannot be used to launch a sandbox. Select your own model account or an organization account.";
  expect(isServerFailureCode(code)).toBe(true);
  expect(API_FAILURE_STATUS[code]).toBe(422);
  expect(API_FAILURE_HELP[code]).toBe(help);
  expect(launchFailureHelp(code, { reason: "credential_refused" }, "Untrusted message")).toBe(help);
  expect(launchFailureHelp("credential_refused", undefined, help)).toBe(
    "The account credential was refused, revoked or expired. Replace or reconnect it before retrying.",
  );
  expect(launchFailureHelp("unknown", undefined, help)).toBeUndefined();
});
