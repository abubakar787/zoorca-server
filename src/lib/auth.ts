import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import mongoose from "mongoose";
import { jwt } from "better-auth/plugins";

import { env } from "../config/env.js";

export const createAuth = () => {
  const client = mongoose.connection.getClient();

  const db = client.db(env.DB_NAME);

  return betterAuth({
    appName: "ZOORCA Fashion & Footwear",

    baseURL: env.BETTER_AUTH_URL,

    secret: env.BETTER_AUTH_SECRET,

    database: mongodbAdapter(db, {
      client,
    }),
    plugins: [
  jwt({
    jwt: {
      issuer: env.BETTER_AUTH_URL,
      audience: "zoorca-api",
      expirationTime: "15m",

      definePayload: ({ session }) => ({
        sid: session.id,
      }),
    },

    disableSettingJwtHeader: true,
  }),
],

    trustedOrigins: [env.CLIENT_URL],

    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      requireEmailVerification: false,
    },

    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "buyer",
          input: false,
        },
      },
    },
  });
};

export type Auth = ReturnType<typeof createAuth>;