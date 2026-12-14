import type { AgentMessageDisplay } from "./AgentMessageDisplay";
import type { PromptWellbeingResult } from "./PromptWellbeingResult";
export type AgentMessageModeration = {
    promptWellbeingResults: Array<PromptWellbeingResult> | null;
    moderated: boolean;
    display: AgentMessageDisplay | null;
};
