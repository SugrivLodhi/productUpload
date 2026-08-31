import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";

const s3 = new S3Client({
  region: process.env.AWS_REGION || "ap-south-1",
});

const BUCKET = process.env.S3_BUCKET;
const URL_EXPIRY_SECONDS = 60 * 60 * 24 * 7; // 7 days

/**
 * Uploads an image buffer to S3 and returns the object key.
 * We do not store public HTTPS URLs because the bucket may not allow
 * public reads. Instead, signed URLs are generated on demand.
 *
 * @param {Buffer} buffer
 * @param {string} mimeType - e.g. "image/jpeg"
 * @returns {Promise<string>} S3 object key
 */
export async function uploadImageToS3(buffer, mimeType) {
  if (!BUCKET) {
    throw new Error("S3_BUCKET is not configured in environment");
  }

  const ext = mimeType.split("/").pop() || "jpg";
  const key = `products/${uuidv4()}.${ext}`;

  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mimeType,
    })
  );

  return key;
}

/**
 * Generates a time-limited signed URL for an S3 object key.
 * @param {string} key
 * @returns {Promise<string>}
 */
export async function getSignedImageUrl(key) {
  if (!BUCKET || !key) return "";
  const command = new GetObjectCommand({ Bucket: BUCKET, Key: key });
  return getSignedUrl(s3, command, { expiresIn: URL_EXPIRY_SECONDS });
}
