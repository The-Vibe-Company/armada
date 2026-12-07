"use client";

import { MORPH_MODEL_IDS } from "@armada/core";
import { ZAI_MODEL_IDS } from "@armada/core/zai-coding-plan";
import { PlanModelField } from "@/components/model-accounts";

export function AddAccountPlanModels({ kind, idPrefix }: { kind: "morph" | "zai"; idPrefix: string }) {
  return <PlanModelField kind={kind} idPrefix={idPrefix} models={kind === "zai" ? ZAI_MODEL_IDS : MORPH_MODEL_IDS} />;
}
