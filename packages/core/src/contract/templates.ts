import { z } from "zod";
import type { LaunchTemplate, TemplateDefinition } from "../templates.ts";

export type TemplateListItem = LaunchTemplate & { currentDefinition: TemplateDefinition };

export const templateAccountSteps = z
  .array(
    z.strictObject({
      credentialId: z.guid().toLowerCase(),
      credentialVersion: z.int().positive(),
      model: z.string().min(1).max(200).optional(),
      thresholdPercent: z.number().positive().max(100).optional(),
    }),
  )
  .min(1)
  .max(32);

export type TemplateAccountStep = z.output<typeof templateAccountSteps>[number];
