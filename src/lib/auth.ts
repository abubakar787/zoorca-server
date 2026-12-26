import { registrationFields, registrationDatabaseHooks, validateSignup } from "./registration-policy.js";
import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import mongoose from "mongoose";
import { jwt } from "better-auth/plugins";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { ObjectId } from "mongodb";

import { env } from "../config/env.js";
import { authBrowserOrigin } from "../config/hosted-demo.js";
import { readGoogleAuthConfig } from "../config/google-auth-env.js";
import { readPasswordRecoveryConfig } from "../config/password-recovery-env.js";
import {
  RESET_PASSWORD_EXPIRY_SECONDS,
  maySendPasswordReset,
  sendPasswordResetEmail,
} from "../integrations/email/password-recovery.js";

const idCandidates = (id: string): (ObjectId | string)[] =>
  ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];

export const createAuth = () => {
  const client = mongoose.connection.getClient();

  const db = client.db(env.DB_NAME);
  const google = readGoogleAuthConfig(process.env);
  const recovery = readPasswordRecoveryConfig(process.env, env.CLIENT_URL, env.NODE_ENV);
  if (recovery && process.env.VERCEL === "1") {
    throw new Error("Hosted password recovery requires a verified background delivery integration");
  }

  // Only deliver reset links to existing credential users, never Google-only users.
  // Use the authenticated library-supplied identity, not any caller-supplied user ID.
  const deliverRecovery = async (user: { id: string; email: string }, token: string) => {
    if (!recovery) return;
    const current = await db.collection<{ _id: ObjectId | string; email: string; isBanned?: boolean }>("user")
      .findOne({ _id: { $in: idCandidates(user.id) } }, { projection: { email: 1, isBanned: 1 } });
    if (!current || current.email !== user.email || current.isBanned === true) return;
    const credential = await db.collection<{ userId: string | ObjectId; providerId: string; password?: string }>("account")
      .findOne({
        userId: { $in: idCandidates(user.id) },
        providerId: "credential",
        password: { $type: "string", $ne: "" },
      }, { projection: { _id: 1 } });
    if (!maySendPasswordReset(recovery, user.email, Boolean(credential), false)) return;
    await sendPasswordResetEmail(recovery, user.email, token);
    console.info("ZOORCA password reset email accepted by provider.");
  };

  return betterAuth({
    appName: "ZOORCA Fashion & Footwear",

    baseURL: authBrowserOrigin(),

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

    // No client-supplied IP headers are trusted. In this single-process setup,
    // counters are conservative/shared; configure trusted ingress and distributed
    // limits as part of production deployment.
    ...(recovery ? {
      advanced: { ipAddress: { ipAddressHeaders: [] } },
      rateLimit: {
        enabled: true,
        window: 10,
        max: 100,
        customRules: {
          "/request-password-reset": { window: 60, max: 5 },
          "/reset-password": { window: 60, max: 10 },
          "/change-password": { window: 60, max: 10 },
        },
      },
    } : {}),

    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const body = ctx.body as Record<string, unknown> | undefined;
        if (ctx.path === "/sign-up/email") validateSignup(body);
        if (ctx.path === "/request-password-reset" && recovery &&
            body?.redirectTo !== recovery.resetPage) {
          throw new APIError("BAD_REQUEST", { message: "Invalid password reset destination" });
        }

        // A change-password operation must revoke all OTHER sessions.
        // The current session stays valid; it can be logged out explicitly.
        if (ctx.path === "/change-password" && body?.revokeOtherSessions !== true) {
          throw new APIError("BAD_REQUEST", { message: "Other sessions must be revoked" });
        }
      }),
    },

    // Always use the existing Better Auth callback/state/session flow.
    // Google is optional; email/password accounts remain supported.
    socialProviders: google ? {
      google: {
        clientId: google.clientId,
        clientSecret: google.clientSecret,
        prompt: "select_account",
        includeGrantedScopes: false,
      },
    } : {},

    // Existing password accounts are NOT auto-linked by matching email.
    // This project does not offer account linking until an explicit,
    // authenticated linking/recovery workflow is built and tested.
    account: {
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: false,
        allowDifferentEmails: false,
      },
    },

    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
      requireEmailVerification: false,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: RESET_PASSWORD_EXPIRY_SECONDS,
      revokeSessionsOnPasswordReset: true,
      ...(recovery ? {
        sendResetPassword: async ({ user, token }: { user: { id: string; email: string }; token: string }) => {
          // Do not await delivery in this callback. Better Auth responds generically
          // for known/unknown email addresses. Catch and sanitize asynchronous errors.
          void deliverRecovery(user, token).catch(() => {
            console.error("ZOORCA password reset email could not be sent.");
          });

        },
      } : {}),
    },

    databaseHooks: registrationDatabaseHooks,
    user: { additionalFields: registrationFields },
  });
};

export type Auth = ReturnType<typeof createAuth>;
