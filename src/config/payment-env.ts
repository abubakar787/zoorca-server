import "dotenv/config";
import { z } from "zod";
import { sandboxPaymentsAllowed, isHostedDemo, httpsOrigin } from "./hosted-demo.js";

// This first adapter is sandbox-only. Missing settings do not break auth,
// products or order APIs; configuration is loaded when a payment is requested.
const schema = z.object({
  STRIPE_SECRET_KEY: z.string().trim().regex(/^(?:sk|rk)_test_[A-Za-z0-9_-]+$/),
  STRIPE_WEBHOOK_SECRET: z.string().trim().regex(/^whsec_[A-Za-z0-9_-]+$/),
  PAYMENT_RESULT_URL: z.string().url().refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)));
  }),
});
export const getPaymentConfig = () => {
  if (!sandboxPaymentsAllowed()) {
    throw new Error("Stripe sandbox is restricted to the Zoorca development environment");
  }
  const result = schema.safeParse({
    ...process.env,
    PAYMENT_RESULT_URL: process.env.PAYMENT_RESULT_URL ?? (isHostedDemo() ? new URL("/api/v1/payments/result", process.env.BETTER_AUTH_URL).toString() : "http://localhost:5000/api/v1/payments/result"),
  });
  if (!result.success) throw new Error("Invalid payment configuration: " + result.error.issues.map(i => i.path.join(".")).join(", "));
  if (isHostedDemo() && new URL(result.data.PAYMENT_RESULT_URL).origin !== httpsOrigin(process.env.BETTER_AUTH_URL)) {
    throw new Error("Hosted payment callbacks require the configured API origin");
  }
  return result.data;
};
