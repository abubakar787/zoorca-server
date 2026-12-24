import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { categoryCollection, ensureCategoryIndexes } from "../modules/categories/category.service.js";
import { normalizeCategoryName } from "../modules/categories/category.validation.js";

const categories = [
  { name: "Footwear", slug: "footwear", description: "Shoes, sandals and everyday footwear." },
  { name: "Three Piece", slug: "three-piece", description: "Three-piece clothing sets." },
  { name: "Saree", slug: "saree", description: "Traditional and contemporary sarees." },
  { name: "T-Shirt", slug: "t-shirt", description: "Casual T-shirts and everyday essentials." },
  { name: "Panjabi", slug: "panjabi", description: "Traditional Panjabi fashion." },
] as const;

async function main() {
  let connected = false;
  try {
    if (env.NODE_ENV !== "development" || env.DB_NAME !== "zoorca_dev") {
      throw new Error("Category seeding restricted to zoorca_dev");
    }
    await connectDB();
    connected = true;
    if (mongoose.connection.name !== "zoorca_dev") throw new Error("Unexpected database");
    await ensureCategoryIndexes();
    let created = 0;
    let skipped = 0;
    // Validate conflicts before writing. Existing category contents never change.
    for (const category of categories) {
      const match = await categoryCollection().findOne({
        $or: [{ slug: category.slug }, { nameKey: normalizeCategoryName(category.name) }],
      });
      if (match && (match.slug !== category.slug || match.nameKey !== normalizeCategoryName(category.name))) {
        console.error(`Category seed conflict: ${category.name}`);
        throw new Error("Conflicting category");
      }
    }
    for (const category of categories) {
      const now = new Date();
      const result = await categoryCollection().updateOne(
        { slug: category.slug, nameKey: normalizeCategoryName(category.name) },
        { $setOnInsert: {
          _id: new ObjectId(), ...category, nameKey: normalizeCategoryName(category.name),
          isActive: true, imageUrl: null, createdAt: now, updatedAt: now, usageVersion: 0,
        } }, { upsert: true },
      );
      if (result.upsertedCount === 1) {
        created++;
        console.log(`CREATED: ${category.name}`);
      } else {
        skipped++;
        console.log(`SKIPPED: ${category.name} (existing category unchanged)`);
      }
    }
    console.log(`CATEGORY SEED COMPLETE: ${created} created, ${skipped} skipped`);
  } catch (error) {
    console.error("Category seed failed", { name: error instanceof Error ? error.name : "UnknownError" });
    process.exitCode = 1;
  } finally {
    if (connected) await mongoose.disconnect();
  }
}

void main();
