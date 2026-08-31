# GearX Product Upload Pipeline (OpenAI + MongoDB Atlas)

Implements the flow: file validation → quality checks → content moderation →
AI title/description generation → duplicate detection → retailer review/approve.

## Install

```bash
npm install
```

This pulls in:
- `express`, `multer` — API server + file upload handling
- `sharp` — image decoding, resizing, blur/exposure analysis, perceptual hashing (Stage 1, 2 & 5)
- `file-type` — magic-byte file type detection (Stage 1)
- `@aws-sdk/client-rekognition` — hosted content moderation model (Stage 3)
- `openai` — GPT-4o vision for listing generation, text-embedding-3-small for duplicate detection (Stage 4 & 5)
- `mongodb` — official driver, used both as the product DB and (via Atlas Vector Search) the duplicate-detection index (Stage 5)
- `uuid`, `dotenv` — session IDs, env config

## Setup

```bash
cp .env.example .env
# fill in AWS, OpenAI, and MongoDB credentials
```

### Important: Vector Search requires MongoDB Atlas

`$vectorSearch` is an **Atlas-only** feature (not available on self-hosted/
Community Server MongoDB). If your existing MongoDB is Atlas, you're set —
just enable Vector Search on the cluster. If it's self-hosted, either
migrate the `products` collection to Atlas, or fall back to a self-hosted
vector option later (see note at bottom).

### Create the products collection + Vector Search index

The pipeline expects documents in the `products` collection shaped like:

```json
{
  "_id": "product-uuid",
  "title": "string",
  "thumbnailUrl": "string",
  "productUrl": "string",
  "category": "string",
  "pHash": "hex string (perceptual hash of primary image)",
  "textEmbedding": [1536 floats],
  "createdAt": "date"
}
```

Create a Vector Search index (via Atlas UI → Search → Create Search Index →
JSON Editor, or the Atlas CLI/API) named to match `MONGODB_VECTOR_INDEX_NAME`:

```json
{
  "fields": [
    {
      "type": "vector",
      "path": "textEmbedding",
      "numDimensions": 1536,
      "similarity": "cosine"
    }
  ]
}
```

Also add a regular (non-vector) index on `pHash` for fast exact-match lookups:

```js
db.products.createIndex({ pHash: 1 });
```

## Run

```bash
npm start
```

## Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /api/products/upload` | Upload 5-10 images (multipart `images` field), runs full pipeline |
| `POST /api/products/:sessionId/regenerate` | Regenerate title/description with optional steering instruction |
| `POST /api/products/:sessionId/approve` | Approve + publish, indexes product into MongoDB for future duplicate checks |

## Pipeline stage order (cost-ascending, short-circuit on failure)

1. **File validation** — `validators/fileValidator.js` — corrupted/invalid files, $0, ms
2. **Quality checks** — `validators/qualityValidator.js` — blur (Laplacian variance), exposure/contrast, $0, ms
3. **Moderation** — `validators/moderationValidator.js` — AWS Rekognition, ~$0.001, ~200ms
4. **AI generation** — `ai/generateListing.js` — OpenAI GPT-4o vision + JSON mode, ~$0.01-0.03, 1-3s
5. **Duplicate check** — `duplicates/duplicateChecker.js` — two signals against MongoDB:
   - exact `pHash` match (indexed query, catches re-uploaded photos)
   - `$vectorSearch` on `textEmbedding` (catches same product, different photo)

Each stage only runs if every prior stage passed — see `pipeline.js`.

## Why two separate duplicate signals instead of one?

OpenAI has no image-embedding endpoint, only text embeddings + the vision
chat model. So:
- **Perceptual hash** (local, `sharp`, $0) catches "literally the same photo
  file re-uploaded" — an *exact* Mongo query on an indexed field, no vector
  search needed for this case.
- **Text embedding of the generated title/description** via `$vectorSearch`
  catches "same product, different photo" — semantic similarity, not pixel
  similarity.

Each match reports `matchType`: `"identical_image"` or `"similar_product"`
so the retailer-facing warning can be worded appropriately.

## Notes / things to adapt for production

- Session storage in `server.js` is in-memory (`Map`) — swap for Redis or a
  short-TTL MongoDB collection.
- Tune `BLUR_VARIANCE_THRESHOLD`, `TEXT_SIMILARITY_THRESHOLD`,
  `VECTOR_SEARCH_NUM_CANDIDATES`, and moderation confidence against real
  retailer upload samples.
- Model choice: `gpt-4o` is used for accuracy; swap to `gpt-4o-mini` in
  `ai/generateListing.js` for lower cost/latency if quality holds up.
- If you later want true pixel/visual similarity (not just text-derived),
  add a CLIP-based embedding provider (Replicate, HuggingFace Inference, AWS
  Bedrock Titan Multimodal) as a third signal, storing that vector alongside
  `textEmbedding` in the same document.
- Add auth middleware before these routes go anywhere near production.
