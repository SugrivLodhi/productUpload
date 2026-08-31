import sharp from "sharp";

// Thresholds are starting points - tune against real retailer uploads.
const BLUR_VARIANCE_THRESHOLD = 30;              // Laplacian variance; lower = blurrier
const LOW_CONTRAST_THRESHOLD = 18;               // standard deviation of grayscale pixels
const HIGHLIGHT_CLIP_THRESHOLD = 250;            // pixel value considered blown-out
const SHADOW_CLIP_THRESHOLD = 8;                 // pixel value considered crushed black
const MAX_CLIP_PERCENTAGE = 95;                  // allow white-background product photos
const ANALYSIS_SIZE = 256;                       // resize long edge to this for fast, consistent metrics

/**
 * Computes basic quality metrics for an image buffer:
 * - Blur via Laplacian variance
 * - Exposure via highlight/shadow clipping percentages (more robust than mean brightness
 *   for product photos with white backgrounds)
 * - Contrast via standard deviation of grayscale pixels
 *
 * @param {Buffer} buffer
 * @returns {Promise<{valid: boolean, reason?: string, metrics: object}>}
 */
export async function validateQuality(buffer) {
  try {
    const { data, info } = await sharp(buffer)
      .resize(ANALYSIS_SIZE, ANALYSIS_SIZE, { fit: "inside" })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const pixels = Array.from(data);
    const n = pixels.length;
    const mean = pixels.reduce((a, b) => a + b, 0) / n;

    // Standard deviation (contrast proxy)
    const variance = pixels.reduce((sum, p) => sum + (p - mean) ** 2, 0) / n;
    const stdDev = Math.sqrt(variance);

    // Exposure: percentage of clipped highlights / shadows
    const highlightClipCount = pixels.filter((p) => p >= HIGHLIGHT_CLIP_THRESHOLD).length;
    const shadowClipCount = pixels.filter((p) => p <= SHADOW_CLIP_THRESHOLD).length;
    const highlightClipPct = (highlightClipCount / n) * 100;
    const shadowClipPct = (shadowClipCount / n) * 100;

    // Laplacian variance (blur proxy)
    const width = info.width;
    const height = info.height;
    const laplacianValues = [];

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;
        const center = pixels[idx];
        const left = pixels[idx - 1];
        const right = pixels[idx + 1];
        const top = pixels[idx - width];
        const bottom = pixels[idx + width];
        const laplacian = 4 * center - left - right - top - bottom;
        laplacianValues.push(laplacian);
      }
    }

    const laplacianMean = laplacianValues.reduce((a, b) => a + b, 0) / laplacianValues.length;
    const laplacianVariance =
      laplacianValues.reduce((sum, v) => sum + (v - laplacianMean) ** 2, 0) /
      laplacianValues.length;

    const metrics = {
      meanBrightness: Number(mean.toFixed(2)),
      stdDev: Number(stdDev.toFixed(2)),
      laplacianVariance: Number(laplacianVariance.toFixed(2)),
      highlightClipPct: Number(highlightClipPct.toFixed(2)),
      shadowClipPct: Number(shadowClipPct.toFixed(2)),
    };

    if (laplacianVariance < BLUR_VARIANCE_THRESHOLD) {
      return {
        valid: false,
        reason: `Image appears too blurry (Laplacian variance ${metrics.laplacianVariance} < ${BLUR_VARIANCE_THRESHOLD})`,
        metrics,
      };
    }

    // Reject only when almost the entire frame is blown out. If the image still
    // has decent contrast and sharpness (likely a product on a white background),
    // allow it through even if the highlight percentage is high.
    const hasDetail = stdDev > 20 && laplacianVariance > 60;
    if (highlightClipPct > MAX_CLIP_PERCENTAGE && !hasDetail) {
      return {
        valid: false,
        reason: `Image appears overexposed (${metrics.highlightClipPct}% of pixels near pure white)`,
        metrics,
      };
    }

    if (shadowClipPct > MAX_CLIP_PERCENTAGE) {
      return {
        valid: false,
        reason: `Image appears underexposed (${metrics.shadowClipPct}% of pixels near pure black)`,
        metrics,
      };
    }

    if (stdDev < LOW_CONTRAST_THRESHOLD) {
      return {
        valid: false,
        reason: `Image appears low contrast (std dev ${metrics.stdDev} < ${LOW_CONTRAST_THRESHOLD})`,
        metrics,
      };
    }

    return { valid: true, metrics };
  } catch (err) {
    return { valid: false, reason: "Failed to analyze image quality", metrics: {} };
  }
}

/**
 * Runs quality checks on all uploaded images.
 */
export async function validateAllQuality(buffers) {
  const results = await Promise.all(buffers.map((b) => validateQuality(b)));
  const anyInvalid = results.some((r) => !r.valid);

  return {
    valid: !anyInvalid,
    results,
  };
}
