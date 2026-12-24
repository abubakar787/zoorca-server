import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(5000),

  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  CLIENT_URL: z.string().url().default("http://localhost:3000"),

  MONGODB_URI: z.string().min(1),

  DB_NAME: z.string().min(1),

  BETTER_AUTH_URL: z.string().url(),

  BETTER_AUTH_SECRET: z.string().min(32),
});

const parsedEnv = envSchema.safeParse(process.env);
if (!parsedEnv.success) {
  throw new Error("Invalid server configuration: " + parsedEnv.error.issues.map(issue => issue.path.join(".")).join(", "));
}
export const env = parsedEnv.data;