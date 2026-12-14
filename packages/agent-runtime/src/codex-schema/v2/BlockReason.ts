export type BlockReason = {
    "kind": "protection";
    protectionType: string;
} | {
    "kind": "cyber";
    trustedAccess?: boolean;
};
