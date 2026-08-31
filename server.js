import "dotenv/config";
import express from "express";
import multer from "multer";
import { v4 as uuidv4 } from "uuid";
import { runUploadPipeline } from "./pipeline.js";
import { regenerateListing } from "./ai/generateListing.js";
import { indexApprovedProduct, getTextEmbedding } from "./duplicates/duplicateChecker.js";
import { getDb, getProductsCollection } from "./db/mongo.js";
import { uploadImageToS3, getSignedImageUrl } from "./s3.js";

const app = express();
app.use(express.json());
app.use(express.static("public"));

const upload = multer({ storage: multer.memoryStorage() });

// In-memory session store for demo purposes.
// In production: use Redis or a DB, keyed by uploadSessionId, with a TTL.
const sessions = new Map();

/**
 * Attaches signed S3 image URLs to product documents for the UI.
 */
async function enrichProductImages(products) {
  return Promise.all(
    products.map(async (p) => {
      const enriched = { ...p };
      if (p.thumbnailKey) {
        enriched.thumbnailUrl = await getSignedImageUrl(p.thumbnailKey);
      } else if (p.thumbnailUrl && !p.thumbnailUrl.startsWith("http")) {
        enriched.thumbnailUrl = await getSignedImageUrl(p.thumbnailUrl);
      }
      if (p.productKey) {
        enriched.productUrl = await getSignedImageUrl(p.productKey);
      } else if (p.productUrl && !p.productUrl.startsWith("http")) {
        enriched.productUrl = await getSignedImageUrl(p.productUrl);
      }
      return enriched;
    })
  );
}

/**
 * GET /api/debug/db
 * Diagnostic endpoint: shows connected database, collections, and product count.
 */
app.get("/api/debug/db", async (req, res) => {
  try {
    const db = await getDb();
    const collection = getProductsCollection(db);
    const collections = await db.listCollections().toArray();
    const count = await collection.countDocuments();
    res.json({
      databaseName: db.databaseName,
      collectionName: collection.collectionName,
      productCount: count,
      collections: collections.map((c) => c.name),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "DB debug failed", message: err.message });
  }
});

/**
 * GET /api/products
 * Returns a list of approved/indexed products for the product table.
 */
app.get("/api/products", async (req, res) => {
  try {
    const db = await getDb();
    const collection = getProductsCollection(db);
    const products = await collection
      .find({}, { projection: { textEmbedding: 0 } })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    console.log(`[GET /api/products] db=${db.databaseName}, collection=${collection.collectionName}, count=${products.length}`);
    res.json({ products: await enrichProductImages(products) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch products", message: err.message });
  }
});

/**
 * POST /api/products/upload
 * Retailer uploads 5-10 images. Runs the full validation -> generation ->
 * duplicate-check pipeline and returns generated content for review.
 *
 * Images are NOT uploaded to S3 here. S3 upload happens only on approval,
 * so rejected/corrupted images never reach the bucket.
 */
app.post("/api/products/upload", upload.array("images", 10), async (req, res) => {
  try {
    const buffers = req.files.map((f) => f.buffer);
    const mimeTypes = req.files.map((f) => f.mimetype);
    const primaryIndex = Number(req.body.primaryIndex || 0);
    const context = {
      category: req.body.category,
      brand: req.body.brand,
    };

    const result = await runUploadPipeline(buffers, primaryIndex, context);

    if (result.status === "rejected") {
      return res.status(422).json(result);
    }

    // Stash session data server-side so regenerate/approve don't need
    // to re-upload images or re-run validation/moderation.
    const sessionId = uuidv4();
    sessions.set(sessionId, {
      primaryImageBuffer: buffers[primaryIndex],
      allImageBuffers: buffers,
      mimeTypes,
      primaryIndex,
      pHash: result.primaryImageHash,
      textEmbedding: result.primaryTextEmbedding,
      context,
    });

    res.json({
      sessionId,
      generatedListing: result.generatedListing,
      duplicateWarning: result.duplicateWarning,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Pipeline failed", message: err.message });
  }
});

/**
 * POST /api/products/:sessionId/regenerate
 * Retailer requests regeneration with an optional steering instruction.
 * Skips validation/moderation entirely - only re-runs the AI generation call.
 */
app.post("/api/products/:sessionId/regenerate", async (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found or expired" });

  try {
    const { instruction = "" } = req.body;
    const listing = await regenerateListing(
      session.primaryImageBuffer,
      session.mimeTypes[session.primaryIndex] || "image/jpeg",
      instruction,
      session.context
    );
    res.json({ generatedListing: listing });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Regeneration failed", message: err.message });
  }
});

/**
 * POST /api/products/:sessionId/approve
 * Retailer approves the final title/description. Only at this point do we
 * upload the images to S3, so no rejected/corrupted files reach the bucket.
 * The primary image is used for the thumbnail/product URL, and all image keys
 * are stored in the document. Indexes the product into MongoDB for future
 * duplicate checks.
 */
app.post("/api/products/:sessionId/approve", async (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found or expired" });

  try {
    const { title, description } = req.body;
    const productId = uuidv4();

    // Retailer may have edited the AI-generated text or regenerated it since
    // upload, so re-embed the final approved copy rather than trusting the
    // cached embedding from the original generation call.
    const finalTextEmbedding = await getTextEmbedding(title, description);

    // Upload all approved images to S3 on approval - nothing reaches S3 earlier.
    const imageKeys = await Promise.all(
      session.allImageBuffers.map((buf, i) => uploadImageToS3(buf, session.mimeTypes[i]))
    );
    const primaryImageKey = imageKeys[session.primaryIndex];

    const db = await getDb();
    const collection = getProductsCollection(db);
    await indexApprovedProduct(productId, finalTextEmbedding, session.pHash, {
      title,
      description,
      thumbnailKey: primaryImageKey,
      productKey: primaryImageKey,
      imageKeys,
      category: session.context.category,
    });

    const countAfter = await collection.countDocuments();
    console.log(`[approve] published productId=${productId} to db=${db.databaseName}, collection=${collection.collectionName}, totalDocs=${countAfter}, images=${imageKeys.length}`);

    // TODO: persist product to your primary DB + trigger search indexing here

    sessions.delete(req.params.sessionId);
    res.json({
      status: "published",
      productId,
      thumbnailUrl: await getSignedImageUrl(primaryImageKey),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Approval/publish failed", message: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`GearX pipeline server running on port ${PORT}`));
