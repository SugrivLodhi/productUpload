import { MongoClient } from "mongodb";

let client;
let db;

/**
 * Returns a cached MongoDB connection (reuses one client across the app
 * instead of reconnecting per request).
 */
export async function getDb() {
  if (db) return db;

  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is not configured");
  }

  client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  // If MONGODB_DB_NAME is set, use it explicitly. Otherwise let the driver
  // default to the database named in the connection string.
  const explicitDbName = process.env.MONGODB_DB_NAME;
  db = explicitDbName ? client.db(explicitDbName) : client.db();
  // Log a safe summary of the URI (do not use new URL() on MongoDB connection
  // strings because they can contain multiple comma-separated hosts).
  const uriSummary = process.env.MONGODB_URI.split("@").pop().split("/").shift();
  console.log(`[mongo] connected to db=${db.databaseName}, uri host=${uriSummary}`);
  return db;
}

export function getProductsCollection(database) {
  return database.collection(process.env.MONGODB_PRODUCTS_COLLECTION || "producttesting");
}
