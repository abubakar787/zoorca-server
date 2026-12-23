import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { createAuth } from "../lib/auth.js";

interface SeedUser {
  _id: ObjectId | string;
  email: string;
  role: string;
  updatedAt: Date;
}

const seedAdmin = async (): Promise<void> => {
  try {
    // Development database safety guard
    if (
      env.NODE_ENV !== "development" ||
      env.DB_NAME !== "zoorca_dev"
    ) {
      throw new Error("Admin seed is restricted to zoorca_dev");
    }

    const credentials = z
      .object({
        email: z.string().trim().email().toLowerCase(),
        password: z.string().min(12).max(128),
      })
      .safeParse({
        email: process.env.ZOORCA_ADMIN_EMAIL,
        password: process.env.ZOORCA_ADMIN_PASSWORD,
      });

    if (!credentials.success) {
      throw new Error("Valid admin email and strong password required");
    }

    await connectDB();

    const auth = createAuth();

    const db = mongoose.connection
      .getClient()
      .db(env.DB_NAME);

    const users = db.collection<SeedUser>("user");

    const { email, password } = credentials.data;

    // Prevent accidental duplicate admins
    const existingAdmin = await users.findOne({
      role: "admin",
    });

    if (existingAdmin) {
      console.log("An admin account already exists.");
      return;
    }

    // Never automatically promote an existing account
    const existingUser = await users.findOne({ email });

    if (existingUser) {
      throw new Error("Email already exists. Use a new admin email.");
    }

    // Create account through Better Auth
    const result = await auth.api.signUpEmail({
      body: {
        name: "Zoorca Administrator",
        email,
        password,
      },
    });

    const userId = result.user.id;

    const ids: (string | ObjectId)[] =
      ObjectId.isValid(userId)
        ? [userId, new ObjectId(userId)]
        : [userId];

    // Revoke initial registration session
    await db
      .collection<{ userId: ObjectId | string }>("session")
      .deleteMany({
        userId: { $in: ids },
      });

    // Promote only the newly created account
    const updateResult = await users.updateOne(
      {
        _id: { $in: ids },
        email,
        role: "buyer",
      },
      {
        $set: {
          role: "admin",
          updatedAt: new Date(),
        },
      }
    );

    if (updateResult.modifiedCount !== 1) {
      throw new Error("Admin role assignment failed");
    }

    console.log("Admin account created successfully.");
    console.log(`Admin email: ${email}`);
    console.log("Role: admin");
  } catch (error) {
    console.error(
      "Admin initialization failed:",
      error instanceof Error ? error.message : "Unknown error"
    );

    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
};

seedAdmin();