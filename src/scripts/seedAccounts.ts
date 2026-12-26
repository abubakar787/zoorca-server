import mongoose from "mongoose";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { env } from "../config/env.js";
import { connectDB } from "../config/database.js";
import { createAuth } from "../lib/auth.js";
import { demoSeedMode } from "../config/demo-seed-policy.js";

type Role = "admin" | "seller" | "buyer";
type PasswordKey = "mainAdmin" | "demoAdmin" | "demoUser";

interface SeedAccount {
  name: string;
  email: string;
  role: Role;
  passwordKey: PasswordKey;
}

interface SeedUser {
  _id: ObjectId | string;
  name: string;
  email: string;
  role: Role;
  sellerStatus?: "pending" | "approved" | "rejected";
  sellerSuspended?: boolean;
  isBanned?: boolean;
  updatedAt: Date;
}

class SeedError extends Error {}

// Fixed development fixtures. Never read a privileged role from user input.
const fixtures: SeedAccount[] = [
  { name: "Zoorca Main Administrator", email: "zoorcafashion@gmail.com", role: "admin", passwordKey: "mainAdmin" },
  { name: "Demo Administrator", email: "admin@example.com", role: "admin", passwordKey: "demoAdmin" },
  { name: "Demo Seller One", email: "seller1@example.com", role: "seller", passwordKey: "demoUser" },
  { name: "Demo Seller Two", email: "seller2@example.com", role: "seller", passwordKey: "demoUser" },
  { name: "Demo Buyer One", email: "buyer1@example.com", role: "buyer", passwordKey: "demoUser" },
  { name: "Demo Buyer Two", email: "buyer2@example.com", role: "buyer", passwordKey: "demoUser" },
];

const strongPassword = z.string().min(12).max(128).regex(/[A-Z]/).regex(/[a-z]/);
const passwordSchema = z.object({ mainAdmin: strongPassword.optional(), demoAdmin: strongPassword, demoUser: strongPassword });

const existingMatches = (user: SeedUser, account: SeedAccount): boolean =>
  user.role === account.role &&
  user.isBanned !== true &&
  (account.role !== "seller" ||
    (user.sellerStatus === "approved" && user.sellerSuspended !== true));

const seedAccounts = async (): Promise<void> => {
  let connected = false;

  try {
    // Separate, explicit hosted academic demo mode. Never copy the main admin into it.
    const mode = demoSeedMode(process.argv, {...process.env,NODE_ENV:env.NODE_ENV,DB_NAME:env.DB_NAME});
    if (!mode) throw new SeedError("Seeding requires local zoorca_dev or explicit isolated hosted zoorca_demo.");
    const hosted = mode === "hosted-demo";
    const accounts = hosted ? fixtures.filter(account => account.passwordKey !== "mainAdmin") : fixtures;
    const expectedDb = hosted ? "zoorca_demo" : "zoorca_dev";

    const parsed = passwordSchema.safeParse({
      mainAdmin: hosted ? undefined : process.env.ZOORCA_MAIN_ADMIN_PASSWORD,
      demoAdmin: process.env.ZOORCA_DEMO_ADMIN_PASSWORD,
      demoUser: process.env.ZOORCA_DEMO_USER_PASSWORD,
    });

    if (!parsed.success || (!hosted && !parsed.data.mainAdmin)) {
      throw new SeedError("Provide the required separate passwords (12–128 characters, uppercase and lowercase).");
    }
    const passwords = parsed.data;
    const chosen = Object.values(passwords).filter((value): value is string => value !== undefined);
    if (new Set(chosen).size !== chosen.length) throw new SeedError("Use separate passwords for each credential group.");

    await connectDB();
    connected = true;

    if (mongoose.connection.name !== expectedDb) {
      throw new SeedError("Connected database name does not match the explicit seed target.");
    }

    const auth = createAuth();
    const db = mongoose.connection.getClient().db(env.DB_NAME);
    const users = db.collection<SeedUser>("user");
    const sessions = db.collection<{ userId: ObjectId | string }>("session");

    // Preflight: never promote, unban, reset or overwrite existing accounts.
    for (const account of accounts) {
      const existing = await users.findOne({ email: account.email });
      if (existing && !existingMatches(existing, account)) {
        throw new SeedError(
          `Existing account conflicts with the requested fixture: ${account.email}. No existing account was changed.`
        );
      }
    }

    let created = 0;
    let skipped = 0;

    for (const account of accounts) {
      const existing = await users.findOne({ email: account.email });

      if (existing) {
        if (!existingMatches(existing, account)) {
          throw new SeedError(`Account conflict: ${account.email}.`);
        }
        console.log(`SKIPPED (existing): ${account.email} | ${account.role}`);
        skipped++;
        continue;
      }

      // Better Auth creates its user and credential records and hashes the password.
      const result = await auth.api.signUpEmail({
        body: {
          name: account.name,
          email: account.email,
          password: passwords[account.passwordKey]!,
        },
      }).catch(() => {
        throw new SeedError(`Better Auth signup failed for ${account.email}. Inspect the account before retrying.`);
      });

      const userId = result.user.id;
      if (!userId || result.user.email !== account.email) {
        throw new SeedError(`Unexpected signup result for ${account.email}.`);
      }

      const ids: (string | ObjectId)[] = ObjectId.isValid(userId)
        ? [userId, new ObjectId(userId)]
        : [userId];

      // Revoke the session created automatically by signup.
      await sessions.deleteMany({ userId: { $in: ids } });

      // This CLI-only step can affect only the newly created default-role user.
      // Never expose this operation through a public API.
      if (account.role !== "buyer") {
        const roleUpdate: Partial<SeedUser> = {
          role: account.role,
          updatedAt: new Date(),
        };

        // Approved sellers are synthetic test fixtures, not actual verifications.
        // The real seller application/approval workflow is a separate module.
        if (account.role === "seller") {
          roleUpdate.sellerStatus = "approved";
          roleUpdate.sellerSuspended = false;
        }

        const updated = await users.updateOne(
          { _id: { $in: ids }, email: account.email, role: "buyer" },
          { $set: roleUpdate }
        );
        if (updated.modifiedCount !== 1) {
          throw new SeedError(`Role assignment failed for ${account.email}. A partial account may exist; inspect it before retrying.`);
        }
      }

      const saved = await users.findOne({ _id: { $in: ids }, email: account.email });
      if (!saved || !existingMatches(saved, account)) {
        throw new SeedError(`Account verification failed for ${account.email}.`);
      }

      created++;
      console.log(`CREATED: ${account.email} | ${account.role}`);
    }

    console.log(`\nAccount seed finished: ${created} created, ${skipped} skipped.`);
    console.log("Existing passwords were not changed. Verify each account by signing in.");
  } catch (error) {
    // Avoid printing raw driver/auth exceptions that might contain sensitive values.
    console.error(error instanceof SeedError ? error.message : "Account seed failed. Inspect the local database/server configuration before retrying.");
    process.exitCode = 1;
  } finally {
    if (connected || mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
};

void seedAccounts();
