import type { AnswerAnnotation } from "./AnswerAnnotation";
import type { AnswerReplacement } from "./AnswerReplacement";
import type { BlockReason } from "./BlockReason";
import type { TrustedContacts } from "./TrustedContacts";
export type AgentMessageDisplay = {
    "mode": "show";
    version: 1;
    annotation?: AnswerAnnotation;
    trustedContacts: TrustedContacts;
} | {
    "mode": "hide";
    version: 1;
    replacement: AnswerReplacement;
} | {
    "mode": "block";
    version: 1;
    reason: BlockReason;
};
