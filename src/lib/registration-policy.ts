import { APIError } from "better-auth/api";
import type { BetterAuthOptions } from "better-auth";

const fail = (message: string): never => { throw new APIError("BAD_REQUEST", { message }); };

/** Only an intent may be submitted; neither role nor approval is client-controlled. */
export function validateSignup(body: Record<string, unknown> | undefined): void {
  const data = body ?? {};
  if (["role", "sellerStatus", "sellerSuspended", "isBanned"].some(key => Object.hasOwn(data, key))) {
    fail("Account permissions cannot be supplied at registration");
  }
  if (data.registrationIntent !== undefined && data.registrationIntent !== "buy" && data.registrationIntent !== "sell") {
    fail("Choose Buy or Sell");
  }
  if (typeof data.name !== "string" || data.name.trim().length < 2 || data.name.trim().length > 80) {
    fail("Enter a valid full name");
  }
  if (typeof data.password !== "string" || data.password.length < 8 || data.password.length > 128 ||
      !/[A-Z]/.test(data.password) || !/[a-z]/.test(data.password)) {
    fail("Use at least eight characters with uppercase and lowercase letters");
  }
}

export const registrationFields = {
  role: { type: "string", required: false, defaultValue: "buyer", input: false },
  sellerStatus: { type: "string", required: false, input: false },
} as const;

// The Better Auth adapter persists these fields while creating a NEW user.
// OAuth and internal user creation default to buyer. Existing accounts never
// acquire a role from the signup intent, and no public input can set approval.
export const registrationDatabaseHooks = {
  user: {
    create: {
      before: async (_user, ctx) => {
        const body = ctx?.body as Record<string, unknown> | undefined;
        const sell = ctx?.path === "/sign-up/email" && body?.registrationIntent === "sell";
        return { data: sell ? { role: "seller", sellerStatus: "pending" } : { role: "buyer" } };
      },
    },
  },
} satisfies NonNullable<BetterAuthOptions["databaseHooks"]>;
