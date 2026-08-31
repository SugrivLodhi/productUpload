import OpenAI from "openai";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const SYSTEM_PROMPT = `You are a product listing assistant for GearX, an e-commerce marketplace.
Given a product photo, generate a title and description.

Rules:
- Title: max 80 characters, format roughly "[Brand if visible] [Product Type] [Key Attribute]"
- Description: 2-4 sentences, factual, no marketing fluff, no claims you can't see in the image
- If you cannot identify the product with reasonable confidence, say so honestly
- Respond ONLY with valid JSON in this exact shape:
{
  "title": string,
  "description": string,
  "confidence": "high" | "medium" | "low",
  "detectedCategory": string | null
}`;

/**
 * Generates title + description from the primary product image using
 * OpenAI's GPT-4o vision model with JSON mode for structured output.
 * This is the most expensive stage (~1-3s, real $ cost per call) so it
 * must only run after cheap validation stages have passed.
 * @param {Buffer} primaryImageBuffer
 * @param {string} mimeType - e.g. "image/jpeg"
 * @param {object} [context] - optional retailer-provided hints (category, brand)
 */
export async function generateListing(primaryImageBuffer, mimeType, context = {}) {
  const base64Image = primaryImageBuffer.toString("base64");
  const dataUrl = `data:${mimeType};base64,${base64Image}`;

  const contextHint =
    context.category || context.brand
      ? `Additional context provided by retailer: ${JSON.stringify(context)}`
      : "";

  const response = await openai.chat.completions.create({
    model: "gpt-4o", // use "gpt-4o-mini" for a cheaper/faster option
    response_format: { type: "json_object" },
    max_tokens: 500,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Generate a product title and description for this image. ${contextHint}`,
          },
          {
            type: "image_url",
            image_url: { url: dataUrl },
          },
        ],
      },
    ],
  });

  const raw = response.choices[0]?.message?.content;
  if (!raw) throw new Error("No response from generation model");

  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse AI response as JSON: ${raw}`);
  }
}

/**
 * Regeneration is the same call but accepts a steering instruction
 * (e.g. "make it shorter", "emphasize material") without re-running
 * validation/moderation - those results should be cached by the caller.
 */
export async function regenerateListing(primaryImageBuffer, mimeType, instruction, context = {}) {
  const base64Image = primaryImageBuffer.toString("base64");
  const dataUrl = `data:${mimeType};base64,${base64Image}`;

  const response = await openai.chat.completions.create({
    model: "gpt-4o",
    response_format: { type: "json_object" },
    max_tokens: 500,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: `Generate a product title and description for this image. Retailer instruction for this regeneration: "${instruction}". Context: ${JSON.stringify(context)}`,
          },
          {
            type: "image_url",
            image_url: { url: dataUrl },
          },
        ],
      },
    ],
  });

  const raw = response.choices[0]?.message?.content;
  if (!raw) throw new Error("No response from generation model");
  return JSON.parse(raw);
}
