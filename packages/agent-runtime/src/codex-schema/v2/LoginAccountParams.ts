import type { BedrockProviderId } from "./BedrockProviderId";
import type { LoginAppBrand } from "./LoginAppBrand";
export type LoginAccountParams = {
    "type": "apiKey";
    apiKey: string;
} | {
    "type": "chatgpt";
    codexStreamlinedLogin?: boolean;
    useHostedLoginSuccessPage?: boolean;
    appBrand?: LoginAppBrand | null;
} | {
    "type": "chatgptDeviceCode";
} | {
    "type": "chatgptAuthTokens";
    accessToken: string;
    chatgptAccountId: string;
    chatgptPlanType?: string | null;
} | {
    "type": "amazonBedrock";
    apiKey: string;
    region: string;
    providerId?: BedrockProviderId | null;
} | {
    "type": "amazonBedrockAccessKeys";
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string | null;
    region: string;
    providerId?: BedrockProviderId | null;
};
