import { isHostedDemo } from "./hosted-demo.js";

/** Local CLI only. Never seed real commerce, preview deployments or a Vercel runtime. */
export function demoSeedMode(args: readonly string[], raw: NodeJS.ProcessEnv): "development" | "hosted-demo" | null {
  if (raw.VERCEL === "1") return null;
  if (args.includes("--seed-hosted-demo")) return isHostedDemo(raw) ? "hosted-demo" : null;
  return raw.NODE_ENV === "development" && raw.DB_NAME === "zoorca_dev" ? "development" : null;
}
