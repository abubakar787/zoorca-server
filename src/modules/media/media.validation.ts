import sharp from "sharp";

export type MediaPurpose = "profile" | "product" | "verification";

export const MAX_IMAGE_BYTES = (process.env.VERCEL === "1" ? 4 : 5) * 1024 * 1024;
const MAX_INPUT_PIXELS = 16_000_000;
export const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg", "image/png", "image/webp",
]);

export class MediaError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "MediaError";
  }
}

export interface NormalizedImage {
  body: Buffer;
  contentType: "image/webp";
  width: number;
  height: number;
}

// Inspect bytes before passing data to a decoder. SVG/HTML/PDF/video are not accepted.
const imageType = (buffer: Buffer): string | null => {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  )) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) {
    return "image/jpeg";
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
};

export const normalizeImage = async (
  buffer: Buffer, declaredType: string, purpose: MediaPurpose
): Promise<NormalizedImage> => {
  if (buffer.length === 0) throw new MediaError(400, "Image file is empty");
  if (buffer.length > MAX_IMAGE_BYTES) throw new MediaError(413, `Image exceeds ${MAX_IMAGE_BYTES / (1024 * 1024)} MB`);
  const detected = imageType(buffer);
  if (!detected || detected !== declaredType || !ALLOWED_IMAGE_TYPES.has(declaredType)) {
    throw new MediaError(415, "Only valid JPEG, PNG and WebP images are accepted");
  }
  const maxDimension = purpose === "profile" ? 512 : purpose === "verification" ? 2400 : 1600;
  try {
    const image = sharp(buffer, {
      limitInputPixels: MAX_INPUT_PIXELS,
      failOn: "warning",
      sequentialRead: true,
    });
    const metadata = await image.metadata();
    const expectedFormat = detected.slice("image/".length);
    if (metadata.format !== expectedFormat || !metadata.width || !metadata.height ||
        metadata.width * metadata.height > MAX_INPUT_PIXELS || (metadata.pages ?? 1) > 1) {
      throw new MediaError(415, "Unsupported image dimensions or format");
    }
    // Re-encoding strips metadata (including EXIF/GPS) and original trailing data.
    const result = await image.rotate()
      .resize(maxDimension, maxDimension, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: purpose === "verification" ? 90 : 82 })
      .toBuffer({ resolveWithObject: true });
    if (result.data.length > MAX_IMAGE_BYTES) throw new MediaError(413, "Processed image is too large");
    return {
      body: result.data, contentType: "image/webp",
      width: result.info.width, height: result.info.height,
    };
  } catch (error) {
    if (error instanceof MediaError) throw error;
    throw new MediaError(415, "Image is corrupt, unsupported, or exceeds safe dimensions");
  }
};
