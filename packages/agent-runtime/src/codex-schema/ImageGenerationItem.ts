import type { AbsolutePathBuf } from "./AbsolutePathBuf";
import type { ImageGenerationFailure } from "./ImageGenerationFailure";
import type { ImageGenerationInputImage } from "./ImageGenerationInputImage";
import type { JsonValue } from "./serde_json/JsonValue";
export type ImageGenerationItem = {
    id: string;
    status: string;
    revisedPrompt: string | null;
    transparentBackground?: boolean;
    failure: ImageGenerationFailure | null;
    savedPath?: AbsolutePathBuf;
    inputImages?: Array<ImageGenerationInputImage>;
    generationId: string | null;
    imageMetadata?: {
        [key in string]?: JsonValue;
    };
} & ({
    fileId: string;
} | {
    result: string;
});
