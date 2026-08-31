import {
  RekognitionClient,
  DetectModerationLabelsCommand,
} from "@aws-sdk/client-rekognition";
import OpenAI from "openai";
import { validateFile } from "./fileValidator.js";
import { validateQuality } from "./qualityValidator.js";

const client = new RekognitionClient({ region: process.env.AWS_REGION || "us-east-1" });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Confidence is 0-100. Below this, we don't flag the label.
const MODERATION_CONFIDENCE_THRESHOLD = 60;

const IMAGE_VALIDATION_PROMPT = `You are a STRICT image validation service for the GearX e-commerce platform.
Determine whether the uploaded image is acceptable as a GearX product image.

Requirements:
1. Product relevance: Must clearly show a GearX-related product. GearX explicitly sells musical instruments (e.g., basari, oud, guitar, drums, keyboards, wind/string/percussion instruments), as well as apparel, footwear, sportswear, accessories, gear, equipment, and other supported merchandise. If the image shows a musical instrument, it IS a relevant GearX product. Reject unrelated objects, landscapes, screenshots, memes, documents, animals, food, vehicles, people without a relevant product, or any unrelated content.
2. Product focus: The product must be the primary subject, clearly visible, not mostly hidden/cropped, not heavily pixelated/blurry/distorted. Minor imperfections are OK if the product remains clearly identifiable.
3. Content: Reject sexually explicit, nudity, pornography, sexual acts, sexualized poses, graphic violence, gore, hateful, or otherwise inappropriate content. If a person is present, the image must still primarily represent a legitimate GearX product.
4. Uncertainty: When uncertain, ALWAYS reject. Never guess or infer missing visual information. Never approve based on filename, metadata, or description.

Return ONLY valid JSON with no markdown:
{
  "approved": true | false,
  "reason": "short reason",
  "category": "valid | corrupted | low_quality | unrelated | explicit | inappropriate | unclear",
  "confidence": 0.0
}

"confidence" must be a number from 0.0 to 1.0. "category" must be exactly one of the allowed values. Keep "reason" short.`;

const ALLOWED_CATEGORIES = new Set([
  "valid",
  "corrupted",
  "low_quality",
  "unrelated",
  "explicit",
  "inappropriate",
  "unclear",
]);

async function validateModerationLabels(buffer) {
  const command = new DetectModerationLabelsCommand({
    Image: { Bytes: buffer },
    MinConfidence: MODERATION_CONFIDENCE_THRESHOLD,
  });

  const response = await client.send(command);

  return (response.ModerationLabels || []).map((label) => ({
    name: label.Name,
    confidence: Number(label.Confidence?.toFixed(1)),
  }));
}

function getModerationCategory(labels) {
  const names = labels.map((l) => l.name).join(" ");
  if (/Sex|Nudity|Porn|Suggestive|Bare|Intimate/i.test(names)) {
    return "explicit";
  }
  return "inappropriate";
}

async function runAiValidation(buffer, mimeType) {
  const base64Image = buffer.toString("base64");
  const dataUrl = `data:${mimeType};base64,${base64Image}`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    response_format: { type: "json_object" },
    max_tokens: 300,
    temperature: 0.1,
    messages: [
      { role: "system", content: IMAGE_VALIDATION_PROMPT },
      {
        role: "user",
        content: [
          { type: "text", text: "Evaluate this image as a GearX product image." },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ],
  });

  const raw = response.choices[0]?.message?.content;
  if (!raw) {
    return { approved: false, reason: "AI validation returned no response", category: "unclear", confidence: 0 };
  }

  try {
    const parsed = JSON.parse(raw);
    const category = ALLOWED_CATEGORIES.has(parsed.category) ? parsed.category : "unclear";
    const confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
    return {
      approved: parsed.approved === true,
      reason: String(parsed.reason || ""),
      category,
      confidence,
    };
  } catch {
    return { approved: false, reason: "AI validation returned invalid JSON", category: "unclear", confidence: 0 };
  }
}

/**
 * Runs the full GearX image validation pipeline against a single image:
 * file integrity, quality, content moderation, and AI-based relevance/focus.
 * @param {Buffer} buffer
 * @param {string} [mimeType]
 * @returns {Promise<{approved: boolean, reason: string, category: string, confidence: number}>}
 */
export async function validateImage(buffer, mimeType = "image/jpeg") {
  const fileCheck = await validateFile(buffer);
  if (!fileCheck.valid) {
    return { approved: false, reason: fileCheck.reason, category: "corrupted", confidence: 1.0 };
  }

  const qualityCheck = await validateQuality(buffer);
  if (!qualityCheck.valid) {
    return { approved: false, reason: qualityCheck.reason, category: "low_quality", confidence: 1.0 };
  }

  const moderationLabels = await validateModerationLabels(buffer);
  if (moderationLabels.length > 0) {
    const category = getModerationCategory(moderationLabels);
    const labelNames = moderationLabels.map((l) => `${l.name} (${l.confidence}%)`).join(", ");
    return {
      approved: false,
      reason: `Image failed content moderation: ${labelNames}`,
      category,
      confidence: 1.0,
    };
  }

  const aiResult = await runAiValidation(buffer, mimeType);
  if (aiResult.approved && aiResult.category !== "valid") {
    return { approved: false, reason: aiResult.reason, category: aiResult.category, confidence: aiResult.confidence };
  }

  return aiResult;
}

/**
 * Runs the full GearX image validation pipeline against all uploaded images.
 * @param {Buffer[]} buffers
 * @param {string[]} [mimeTypes]
 * @returns {Promise<{valid: boolean, results: Array<{approved: boolean, reason: string, category: string, confidence: number}>}>}
 */
export async function validateAllImages(buffers, mimeTypes = []) {
  const results = await Promise.all(
    buffers.map((b, i) => validateImage(b, mimeTypes[i] || "image/jpeg"))
  );

  return {
    valid: results.every((r) => r.approved),
    results,
  };
}

/**
 * Runs AWS Rekognition's moderation model against a single image.
 * @param {Buffer} buffer
 * @returns {Promise<{valid: boolean, flaggedLabels: Array<{name: string, confidence: number}>}>}
 */
export async function validateModeration(buffer) {
  const flaggedLabels = await validateModerationLabels(buffer);

  return {
    valid: flaggedLabels.length === 0,
    flaggedLabels,
  };
}

/**
 * Runs AWS Rekognition's moderation model against all uploaded images.
 * @param {Buffer[]} buffers
 * @returns {Promise<{valid: boolean, results: Array<{valid: boolean, flaggedLabels: Array}>}>}
 */
export async function validateAllModeration(buffers) {
  const results = await Promise.all(buffers.map((b) => validateModeration(b)));

  return {
    valid: results.every((r) => r.valid),
    results,
  };
}
