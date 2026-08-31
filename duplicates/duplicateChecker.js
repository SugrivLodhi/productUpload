import sharp from "sharp";
import OpenAI from "openai";
import { getDb, getProductsCollection } from "../db/mongo.js";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Cosine similarity above this on the TEXT embedding = likely same/similar product
const TEXT_SIMILARITY_THRESHOLD = 0.88;
const TOP_K_MATCHES = 5;
// How many candidates Atlas scans before ranking - higher = more accurate, slower.
// Mongo's own guidance is roughly 10-20x numCandidates vs topK.
const VECTOR_SEARCH_NUM_CANDIDATES = 100;

/**
 * Computes a simple average hash (aHash) for near-duplicate image detection.
 * Runs entirely locally via sharp - no API call, milliseconds, $0.
 * Catches the exact same photo being re-uploaded (possibly re-compressed).
 * @returns {Promise<string>} 64-bit hash as a hex string
 */
export async function computePerceptualHash(buffer) {
  const { data } = await sharp(buffer)
    .resize(8, 8, { fit: "fill" })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const mean = data.reduce((a, b) => a + b, 0) / data.length;

  let bits = "";
  for (const pixel of data) {
    bits += pixel >= mean ? "1" : "0";
  }

  let hex = "";
  for (let i = 0; i < 64; i += 4) {
    hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
  }
  return hex;
}

/**
 * Generates a text embedding from the generated title + description
 * using OpenAI's text-embedding-3-small (1536 dimensions).
 */
export async function getTextEmbedding(title, description) {
  const response = await openai.embeddings.create({
    model: "text-embedding-3-small",
    input: `${title}. ${description}`,
  });
  return response.data[0].embedding;
}

/**
 * Checks the primary product image + generated listing against existing
 * GearX products stored in MongoDB. Combines two signals:
 *  1. Exact perceptual hash match - catches the exact same photo re-uploaded
 *     (cheap indexed query, no vector search needed for this case)
 *  2. Atlas $vectorSearch on text embedding - catches the same product
 *     photographed differently (different angle/lighting/background)
 * @param {Buffer} primaryImageBuffer
 * @param {string} title - AI-generated title
 * @param {string} description - AI-generated description
 * @returns {Promise<{hasDuplicates: boolean, matches: Array}>}
 */
export async function checkForDuplicates(primaryImageBuffer, title, description) {
  const db = await getDb();
  const collection = getProductsCollection(db);

  const [pHash, textEmbedding] = await Promise.all([
    computePerceptualHash(primaryImageBuffer),
    getTextEmbedding(title, description),
  ]);

  // --- Signal 1: exact perceptual hash match (identical/re-uploaded photo) ---
  const identicalImageMatches = await collection
    .find({ pHash }, { projection: { title: 1, thumbnailUrl: 1, productUrl: 1 } })
    .limit(TOP_K_MATCHES)
    .toArray();

  // --- Signal 2: Atlas Vector Search on text embedding (semantic similarity) ---
  let vectorMatches = [];
  try {
    vectorMatches = await collection
      .aggregate([
        {
          $vectorSearch: {
            index: process.env.MONGODB_VECTOR_INDEX_NAME || "product_text_embedding_index",
            path: "textEmbedding",
            queryVector: textEmbedding,
            numCandidates: VECTOR_SEARCH_NUM_CANDIDATES,
            limit: TOP_K_MATCHES,
          },
        },
        {
          $project: {
            title: 1,
            thumbnailUrl: 1,
            productUrl: 1,
            score: { $meta: "vectorSearchScore" },
          },
        },
        { $match: { score: { $gte: TEXT_SIMILARITY_THRESHOLD } } },
      ])
      .toArray();
  } catch (err) {
    console.warn("[checkForDuplicates] vector search failed, falling back to perceptual hash only:", err.message);
  }

  // Merge both signals, de-duplicating by product _id, preferring the
  // more specific "identical_image" label when a product appears in both.
  const merged = new Map();

  for (const doc of identicalImageMatches) {
    merged.set(String(doc._id), {
      productId: String(doc._id),
      matchType: "identical_image",
      textSimilarity: null,
      title: doc.title,
      thumbnailUrl: doc.thumbnailUrl,
      productUrl: doc.productUrl,
    });
  }

  for (const doc of vectorMatches) {
    const id = String(doc._id);
    if (merged.has(id)) continue; // already flagged as identical_image, keep that label
    merged.set(id, {
      productId: id,
      matchType: "similar_product",
      textSimilarity: Number(doc.score.toFixed(3)),
      title: doc.title,
      thumbnailUrl: doc.thumbnailUrl,
      productUrl: doc.productUrl,
    });
  }

  const matches = Array.from(merged.values());

  return {
    hasDuplicates: matches.length > 0,
    matches,
    pHash,
    textEmbedding,
  };
}

/**
 * Called after retailer approves the product (step 10 in the flow) -
 * inserts the new product with its text embedding + perceptual hash so
 * future uploads can be checked against it.
 */
export async function indexApprovedProduct(productId, textEmbedding, pHash, metadata) {
  const db = await getDb();
  const collection = getProductsCollection(db);

  await collection.insertOne({
    _id: productId,
    textEmbedding,
    pHash,
    ...metadata,
    createdAt: new Date(),
  });
}
