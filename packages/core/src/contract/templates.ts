import type { LaunchTemplate, TemplateDefinition } from "../templates.ts";

export type TemplateListItem = LaunchTemplate & { currentDefinition: TemplateDefinition };
