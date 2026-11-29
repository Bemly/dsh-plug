export interface StaticWebpTools {
    cwebp: string;
    imagemagick?: string;
    djxl?: string;
}
export interface StaticWebpOptions {
    tools?: StaticWebpTools;
    run?: (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
    tempRoot?: string;
    metadataOnly?: boolean;
    imageHeader?: StaticImageHeader;
    formatHint?: string;
    validateTools?: boolean;
    normalize?: (input: Buffer | Uint8Array | string, options?: StaticWebpOptions) => Promise<NormalizedStaticImage>;
}
export interface StaticImageHeader {
    format: 'png' | 'webp' | 'jpg' | 'gif' | 'bmp' | 'svg' | 'jxl' | 'avif' | 'heic' | 'heif' | 'tif' | 'tiff';
    alpha: boolean;
    metadata: string[];
    orientation: number;
    animated: boolean;
    width?: number;
    height?: number;
}
export interface NormalizedStaticImage {
    buffer: Buffer;
    hash: string;
    storageHash: string;
    sourceHash: string;
    sourceExt: string;
    sourceSize: number;
    orientation: number;
    ext: 'webp';
    mediaType: 'image/webp';
    size: number;
    alpha: boolean;
    usedRecompression: boolean;
    skipped?: boolean;
    animated?: boolean;
}
export interface PreparedStaticImageSend {
    buffer?: Buffer;
    readonly tempPath?: string;
    localPath(): string | undefined;
    cleanup(): void;
}
export declare function assertStaticWebpTools(options?: StaticWebpOptions): StaticWebpTools;
export declare function inspectStaticHeader(buf: Uint8Array, formatHint?: string): StaticImageHeader;
export declare function normalizeStaticImage(input: Buffer | Uint8Array | string, options?: StaticWebpOptions): Promise<NormalizedStaticImage>;
export declare function stripStaticWebpMetadata(input: Buffer | Uint8Array | string, options?: StaticWebpOptions): Promise<NormalizedStaticImage>;
export declare function prepareStaticImageSend(inputPath: string, options?: StaticWebpOptions): Promise<PreparedStaticImageSend>;
