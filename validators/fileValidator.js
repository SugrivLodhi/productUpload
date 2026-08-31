import { fileTypeFromBuffer } from "file-type";
import sharp from "sharp";

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const MIN_DIMENSION = 400; // px
const MAX_DIMENSION = 8000; // px
const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024; // 15MB

/**
 * Validates a single image buffer for corruption / invalid format.
 * This is pure I/O + metadata checking - no model inference, runs in single-digit ms.
 * @param {Buffer} buffer - raw file bytes
 * @returns {Promise<{valid: boolean, reason?: string, metadata?: object}>}
 */
export async function validateFile(buffer) {
  // 1. Size check (cheapest possible check - do first)
  if (!buffer || buffer.length === 0) {
    return { valid: false, reason: "Empty file" };
  }
  if (buffer.length > MAX_FILE_SIZE_BYTES) {
    return { valid: false, reason: "File exceeds maximum size of 15MB" };
  }

  // 2. Magic-byte detection - verifies actual file content, not just extension/claimed MIME
  const detectedType = await fileTypeFromBuffer(buffer);
  if (!detectedType || !ALLOWED_MIME_TYPES.has(detectedType.mime)) {
    return {
      valid: false,
      reason: `Unsupported or unrecognized file type${detectedType ? `: ${detectedType.mime}` : ""}`,
    };
  }

  // 3. Attempt to actually decode the image - catches corrupted/truncated files
  //    that pass the magic-byte check but fail on real decode.
  try {
    const metadata = await sharp(buffer).metadata();

    if (!metadata.width || !metadata.height) {
      return { valid: false, reason: "Could not read image dimensions - file may be corrupted" };
    }
    if (metadata.width < MIN_DIMENSION || metadata.height < MIN_DIMENSION) {
      return {
        valid: false,
        reason: `Image too small (${metadata.width}x${metadata.height}). Minimum is ${MIN_DIMENSION}x${MIN_DIMENSION}`,
      };
    }
    if (metadata.width > MAX_DIMENSION || metadata.height > MAX_DIMENSION) {
      return { valid: false, reason: "Image dimensions exceed maximum allowed" };
    }

    // Force a full pixel decode. Metadata alone can pass for some corrupted files,
    // but decoding every pixel catches truncated/glitched data before expensive AI calls.
    await sharp(buffer).raw().toBuffer();

    return {
      valid: true,
      metadata: {
        format: metadata.format,
        width: metadata.width,
        height: metadata.height,
        sizeBytes: buffer.length,
      },
    };
  } catch (err) {
    // sharp throws if the pixel data can't actually be decoded
    return { valid: false, reason: "File is corrupted or not a valid image" };
  }
}

/**
 * Validates an array of uploaded image buffers (5-10 images per GearX spec).
 */
export async function validateAllFiles(buffers) {
  if (buffers.length < 5 || buffers.length > 10) {
    return {
      valid: false,
      reason: `GearX requires 5-10 images, received ${buffers.length}`,
      results: [],
    };
  }

  const results = await Promise.all(buffers.map((b) => validateFile(b)));
  const anyInvalid = results.some((r) => !r.valid);

  return { valid: !anyInvalid, results };
}
