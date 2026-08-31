import { validateAllImages } from "./validators/moderationValidator.js";
import { generateListing } from "./ai/generateListing.js";
import { checkForDuplicates } from "./duplicates/duplicateChecker.js";

/**
 * Runs the full GearX product-upload pipeline.
 * Stages are ordered cheapest -> most expensive, and the pipeline
 * short-circuits (stops immediately) at the first failing stage.
 *
 * @param {Buffer[]} imageBuffers - 5-10 uploaded images
 * @param {number} primaryIndex - index of the retailer-designated primary image
 * @param {object} [context] - optional retailer hints, e.g. { category, brand }
 */
export async function runUploadPipeline(imageBuffers, primaryIndex = 0, context = {}) {
  const log = { stages: [] };

  // ---- STAGE 1: Full image validation (file, quality, moderation, relevance/focus) ----
  const imageCheck = await validateAllImages(imageBuffers);
  log.stages.push({ stage: "image_validation", passed: imageCheck.valid });
  if (!imageCheck.valid) {
    const firstRejection = imageCheck.results.find((r) => !r.approved);
    return {
      status: "rejected",
      failedAt: "image_validation",
      reason: firstRejection?.reason || "One or more images failed validation",
      details: imageCheck.results,
      log,
    };
  }

  // ---- STAGE 2: AI listing generation (API call, ~$0.01-0.05, 1-3s) ----
  // Only reached once every cheap/moderate-cost check has passed.
  const primaryBuffer = imageBuffers[primaryIndex];
  const listing = await generateListing(primaryBuffer, "image/jpeg", context);
  log.stages.push({ stage: "ai_generation", passed: true });

  // ---- STAGE 3: Duplicate detection (perceptual hash + text embedding + vector search) ----
  // Runs after generation since it uses the generated title/description as a signal.
  const duplicateCheck = await checkForDuplicates(primaryBuffer, listing.title, listing.description);
  log.stages.push({ stage: "duplicate_check", passed: true, foundMatches: duplicateCheck.hasDuplicates });

  return {
    status: "ready_for_review",
    generatedListing: listing,
    duplicateWarning: duplicateCheck.hasDuplicates
      ? {
          message: "Similar products found in GearX catalog",
          matches: duplicateCheck.matches,
        }
      : null,
    // cache for later indexing on approval - avoids recomputing on approve
    primaryImageHash: duplicateCheck.pHash,
    primaryTextEmbedding: duplicateCheck.textEmbedding,
    log,
  };
}
