export type PromptWellbeingResult = {
    inputItemId: string;
    scores: Record<string, number>;
    labels: Array<string>;
};
