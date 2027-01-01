import { TEMPLATE_REFUSAL_HELP } from "./templates.ts";
import { VaultError } from "./vault-error.ts";

export type TemplateRefusalReason = keyof typeof TEMPLATE_REFUSAL_HELP | "external_ref_unavailable";

export function isTemplateRefusalReason(value: unknown): value is TemplateRefusalReason {
  return (
    typeof value === "string" && (value === "external_ref_unavailable" || Object.hasOwn(TEMPLATE_REFUSAL_HELP, value))
  );
}

export class TemplateLaunchRefusal extends VaultError {
  constructor(
    readonly reason: TemplateRefusalReason,
    message = `Template launch refused: ${reason}.`,
  ) {
    super("conflict", message);
  }
}
