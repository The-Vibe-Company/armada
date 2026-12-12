import { expect, test } from "bun:test";
import { scopedEvidence, scopedEvidenceFilter } from "./staging-scoped-evidence.ts";

test("joins scoped smoke failures to candidate operator diagnostics without copying raw log fields", () => {
  const operationId = "00000000-0000-4000-8000-000000000001";
  const requestId = "00000000-0000-4000-8000-000000000002";
  const missingId = "00000000-0000-4000-8000-000000000003";
  const smoke = [
    { step: "scoped_launch_diagnostic", operationId },
    { step: "scoped_message_diagnostic", toolRequestId: requestId },
    { step: "scoped_stop_diagnostic", operationId: missingId, toolRequestId: "invalid filter" },
  ]
    .map((record) => JSON.stringify(record))
    .join("\n");
  const logs = [
    {
      event: "operator_failure",
      phase: "scoped.child_launch.dispatch_admission",
      operationId,
      code: "child_dispatch_not_admitted",
      errorClass: "PostgresError",
      message: "SQLSTATE 42P01",
      extra: "private",
    },
    { event: "operator_failure", phase: "scoped.mcp.message", requestId, message: "private" },
    { event: "http_request", requestId },
    { event: "operator_failure", phase: "scoped.mcp.message" },
  ]
    .map((record) => JSON.stringify(record))
    .join("\n");
  expect(scopedEvidenceFilter(smoke)).toBe(
    `@event:operator_failure AND (@operationId:${operationId} OR @requestId:${requestId} OR @operationId:${missingId})`,
  );
  expect(scopedEvidence(smoke, logs)).toEqual({
    step: "scoped_server_evidence",
    diagnostics: [
      {
        operationId,
        phase: "scoped.child_launch.dispatch_admission",
        code: "child_dispatch_not_admitted",
        errorClass: "PostgresError",
        sqlState: "42P01",
      },
      { requestId, phase: "scoped.mcp.message" },
    ],
    unmatchedOperationIds: [missingId],
    unmatchedRequestIds: [],
    unmatchedSandboxIds: [],
  });
});

test("malformed candidate logs fail collection instead of reporting missing matches", () => {
  expect(() => scopedEvidence("", "{malformed")).toThrow("Invalid candidate log record.");
});

test("failed launch responses select only correlated staging diagnostics and never their request keys", () => {
  const requestId = crypto.randomUUID();
  const other = crypto.randomUUID();
  const missing = crypto.randomUUID();
  const failure = {
    step: "real_model_launch",
    pass: false,
    code: "dependency_unavailable",
    launchResponse: { httpStatus: 503, timeoutMs: 10000, requestId, requestKey: other },
  };
  const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n");
  const smoke = lines([
    failure,
    failure,
    { ...failure, step: "expiry_launch", launchResponse: { requestId: missing } },
    { ...failure, pass: true, launchResponse: { requestId: other } },
    ...[null, [], 1, other, { requestId: [other] }, { requestId: `${other} OR *` }].map((launchResponse) => ({
      ...failure,
      launchResponse,
    })),
  ]);
  expect(scopedEvidenceFilter(smoke)).toBe(
    `@event:operator_failure AND (@requestId:${requestId} OR @requestId:${missing})`,
  );
  const phase = "docker.launch.reservation";
  const logs = lines([
    { event: "operator_failure", phase, requestId, message: "withheld", requestKey: other },
    { event: "operator_failure", phase, requestId: other },
    { event: "other", phase, requestId: missing },
  ]);
  expect(scopedEvidence(smoke, logs)).toMatchObject({
    diagnostics: [{ phase, requestId }],
    unmatchedRequestIds: [missing],
  });
  expect(JSON.stringify(scopedEvidence(smoke, logs))).not.toContain(other);
});

test("collects Modal parent setup failures before any scoped tool call", () => {
  const parentId = "00000000-0000-4000-8000-000000000001";
  const unrelatedId = "00000000-0000-4000-8000-000000000002";
  const jsonl = (rows: Record<string, unknown>[]) => rows.map((row) => JSON.stringify(row)).join("\n");
  const smoke = jsonl([
    { case: 0, step: "readiness_diagnostic", readinessStep: "scoped_parent_ready", code: "modal_launch_setup_failed" },
    { case: 1, step: "scoped_cleanup_summary", provider: "modal", parentId: unrelatedId },
    { case: 0, step: "scoped_cleanup_summary", provider: "modal", parentId, pass: true },
    { case: 0, step: "scoped_cleanup_summary", provider: "modal", parentId: unrelatedId },
  ]);
  const phase = "modal.launch_setup.workspace";
  const logs = jsonl([
    { event: "operator_failure", phase, sandboxId: parentId, message: "withheld" },
    { event: "operator_failure", phase, sandboxId: unrelatedId },
  ]);
  expect(scopedEvidenceFilter(smoke)).toBe(`@event:operator_failure AND (@sandboxId:${parentId})`);
  expect(scopedEvidence(smoke, logs).diagnostics).toEqual([{ phase, sandboxId: parentId }]);
});
