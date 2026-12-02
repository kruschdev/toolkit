import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';
import type { ErrorDetail, ErrorEnvelope, LegoEnvelope, OkEnvelope } from './envelopes.js';

export type { ErrorDetail, ErrorEnvelope, LegoEnvelope, OkEnvelope };

export type SniffedMimeType =
    | 'application/pdf'
    | 'image/png'
    | 'image/jpeg'
    | 'image/gif'
    | 'image/webp'
    | 'audio/wav'
    | 'audio/mpeg'
    | 'audio/ogg'
    | 'video/webm'
    | 'application/zip';

export interface SanitizeFilenameOptions {
    fallback?: string;
    maxLength?: number;
}

export interface VerifyUploadMimeOptions {
    allowedMimeTypes?: Iterable<string> | readonly string[] | ReadonlySet<string> | null;
    requireMagicMatch?: boolean;
    tool?: string;
}

export interface VerifiedUploadMimeData {
    mimeType: string;
    declaredMime: string | null;
    detectedMime: SniffedMimeType | null;
}

export interface UploadErrorDetails {
    declaredMime?: string | null;
    detectedMime?: SniffedMimeType | null;
    mimeType?: string;
    maxTotalBytes?: number;
    receivedBytes?: number;
    maxFiles?: number;
    maxFileBytes?: number;
    maxFields?: number;
    maxFieldBytes?: number;
    fieldName?: string;
    size?: number;
    [key: string]: unknown;
}

export interface ParsedUploadFile {
    fieldName: string;
    filename: string;
    originalFilename: string;
    mimeType: string;
    detectedMime: SniffedMimeType | null;
    size: number;
    data: Uint8Array;
}

export interface ParsedMultipartData {
    fields: Record<string, string | string[]>;
    files: ParsedUploadFile[];
    totalBytes: number;
}

export interface MultipartBufferInput {
    body: Uint8Array | Buffer | ArrayBuffer | string;
    contentType?: string;
    headers?: Headers | Record<string, string | string[] | undefined>;
}

export type MultipartInput =
    | Request
    | IncomingMessage
    | Readable
    | MultipartBufferInput
    | Uint8Array
    | Buffer
    | ArrayBuffer;

export interface ParseBoundedMultipartOptions {
    contentType?: string;
    maxTotalBytes?: number;
    maxFileBytes?: number;
    maxFiles?: number;
    maxFields?: number;
    maxFieldBytes?: number;
    allowedMimeTypes?: Iterable<string> | readonly string[] | ReadonlySet<string> | null;
    requireMagicMatch?: boolean;
    skipEmptyFiles?: boolean;
    tool?: string;
}

export declare function sanitizeUploadFilename(
    rawFilename?: string,
    options?: SanitizeFilenameOptions
): string;

export declare function sniffMimeMagic(
    bytes: Uint8Array | Buffer | ArrayBuffer | null | undefined
): SniffedMimeType | null;

export declare function verifyUploadMime(
    bytes: Uint8Array | Buffer | ArrayBuffer | null | undefined,
    declaredMime?: string,
    options?: VerifyUploadMimeOptions
): LegoEnvelope<VerifiedUploadMimeData, UploadErrorDetails>;

export declare function parseBoundedMultipart(
    input: MultipartInput,
    options?: ParseBoundedMultipartOptions
): Promise<LegoEnvelope<ParsedMultipartData, UploadErrorDetails>>;

export interface SafeZipLimits {
    readonly maxEntries: number;
    readonly maxEntryUncompressedBytes: number;
    readonly maxTotalUncompressedBytes: number;
    readonly maxCompressionRatio: number;
    readonly compressionRatioMinBytes: number;
    readonly allowedCompressionMethods: readonly number[];
}

export declare const DEFAULT_SAFE_ZIP_LIMITS: SafeZipLimits;
export declare const CAPTURE_EXIF_HEAD_BYTES: number;

export type SafeZipIssueCode =
    | 'ZIP_INVALID'
    | 'ZIP_ENCRYPTED'
    | 'ZIP_UNSUPPORTED_COMPRESSION'
    | 'ZIP_TOO_LARGE'
    | 'ZIP_TOO_MANY_ENTRIES'
    | 'ZIP_ENTRY_TOO_LARGE'
    | 'ZIP_COMPRESSION_RATIO'
    | 'ZIP_UNSAFE_PATH'
    | 'ZIP_SYMLINK'
    | 'ZIP_DUPLICATE_ENTRY';

export interface SafeZipIssue {
    code: SafeZipIssueCode;
    message: string;
    details?: Record<string, unknown>;
}

export interface SafeZipEntry {
    name: string;
    normalizedPath: string;
    compressedSize: number;
    uncompressedSize: number;
    compressionMethod: number;
    localHeaderOffset: number;
    isDirectory: boolean;
    isSymlink: boolean;
    isEncrypted: boolean;
}

export interface SafeZipSkippedEntry {
    name: string;
    reason: 'ignored_metadata';
}

export interface SafeZipInspectionData {
    issues: SafeZipIssue[];
    entries: SafeZipEntry[];
    skipped: SafeZipSkippedEntry[];
    wrapperFolder: string | null;
    isZip64: boolean;
    totalEntries: number;
    totalCompressedBytes: number;
    totalUncompressedBytes: number;
}

export interface InspectSafeZipOptions {
    maxEntries?: number;
    maxEntryUncompressedBytes?: number;
    maxTotalUncompressedBytes?: number;
    maxCompressionRatio?: number;
    compressionRatioMinBytes?: number;
    allowedCompressionMethods?: Iterable<number>;
    ignoreMetadataFiles?: boolean;
    stripWrapperFolder?: boolean;
    knownRootDirs?: Iterable<string>;
    tool?: string;
}

export interface JpegCaptureExif {
    hasExif: boolean;
    orientation: number | null;
    dateTimeOriginal: string | null;
    subSecTimeOriginal: string | null;
    offsetTimeOriginal: string | null;
    captureTimestampSeconds: number | null;
}

export interface ReadJpegCaptureExifOptions {
    maxHeadBytes?: number;
}

export declare function inspectSafeZipArchive(
    input: Uint8Array | Buffer | ArrayBuffer | null | undefined,
    options?: InspectSafeZipOptions
): LegoEnvelope<SafeZipInspectionData, Partial<SafeZipInspectionData> & { issues: SafeZipIssue[] }>;

export declare function readJpegCaptureExif(
    input: Uint8Array | Buffer | ArrayBuffer | null | undefined,
    options?: ReadJpegCaptureExifOptions
): JpegCaptureExif;
