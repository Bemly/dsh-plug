export interface AnimatedImageInfo {
    animated: boolean;
    frames: number;
    delays: number[];
    width?: number;
    height?: number;
    transparent?: boolean;
    fps?: number;
    duration?: number;
}

export type AnimationInfo = AnimatedImageInfo;

export interface EncodeAnimatedToHevcOptions {
    inputPath: string;
    outputPath: string;
    animation: AnimatedImageInfo;
    vaapiDevice?: string;
    signal?: AbortSignal;
}

export interface EncodedAnimatedSticker {
    sprite: Buffer;
    animation: AnimatedImageInfo;
}

export declare function inspectAnimatedImage(buf: Buffer | Uint8Array): AnimatedImageInfo;
export declare function selectFiveFrameIndices(frameCount: number): number[];
export declare function isTransparentYuv(y: number, u: number, v: number): boolean;
export declare function encodeAnimatedToHevc(options: EncodeAnimatedToHevcOptions): Promise<EncodedAnimatedSticker>;
export declare function decodeHevcToGifBuffer(filePath: string, animation: AnimatedImageInfo): Promise<Buffer>;
export declare function renderSpriteFromHevcBuffer(filePath: string, animation: AnimatedImageInfo): Promise<Buffer>;
