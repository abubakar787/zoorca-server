import "dotenv/config";
import { randomUUID } from "node:crypto";
import { getStorageConfig } from "../config/storage-env.js";
import { getStorageProvider } from "../integrations/storage/storage.provider.js";
import type { StorageObject, StorageProvider } from "../integrations/storage/storage.interface.js";

const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};

async function downloadMatches(url: string, expected: Uint8Array): Promise<boolean> {
  const response = await fetch(url, {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Download returned HTTP ${response.status}`);
  const actual = Buffer.from(await response.arrayBuffer());
  return actual.equals(Buffer.from(expected));
}

async function main() {
  let stage = "environment";
  let storage: StorageProvider | undefined;
  const cleanup: StorageObject[] = [];
  let passed = 0;
  let failed = false;
  let cleaned = 0;
  const pass = (label: string) => {
    passed++;
    console.log(`PASS: ${label}`);
  };

  try {
    const config = getStorageConfig();
    assert(
      ["development", "test"].includes(process.env.NODE_ENV ?? "development") &&
      config.R2_BUCKET_NAME === "zoorca-media-dev" &&
      config.R2_PRIVATE_BUCKET_NAME === "zoorca-private-dev" &&
      /^pub-[a-f0-9]+\.r2\.dev$/i.test(new URL(config.R2_PUBLIC_URL).hostname),
      "This script is restricted to Zoorca development buckets and r2.dev"
    );
    pass("Storage environment validated");

    stage = "provider initialization";
    storage = getStorageProvider();
    const id = randomUUID();
    const publicObject: StorageObject = { key: `tests/${id}.png`, visibility: "public" };
    const privateObject: StorageObject = { key: `tests/${id}.txt`, visibility: "private" };
    // 1x1 PNG and synthetic text only; no user documents.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=",
      "base64"
    );
    const privateBytes = Buffer.from("Zoorca storage connectivity test. No personal data.");

    stage = "public upload";
    cleanup.push(publicObject);
    const publicFile = await storage.upload({ ...publicObject, body: png, contentType: "image/png" });
    assert(publicFile.publicUrl && await storage.exists(publicObject), "Public object unavailable");
    pass("Public bucket upload and existence");

    stage = "public URL download";
    assert(await downloadMatches(publicFile.publicUrl!, png), "Public download differs from uploaded image");
    pass("Public image URL and content");

    stage = "private upload";
    cleanup.push(privateObject);
    const privateFile = await storage.upload({ ...privateObject, body: privateBytes, contentType: "text/plain" });
    assert(privateFile.publicUrl === null && await storage.exists(privateObject), "Private object unavailable");
    pass("Private bucket upload and no public URL returned");

    stage = "private signed download";
    const url = await storage.getPrivateDownloadUrl(privateObject.key, 120);
    assert(await downloadMatches(url, privateBytes), "Private download differs from uploaded file");
    pass("Private signed URL and content");

    stage = "unsigned private S3 request";
    const unsigned = new URL(url);
    unsigned.search = "";
    const result = await fetch(unsigned, {
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    const xml = await result.text();
    const code = xml.match(/<Code>([a-zA-Z0-9_]+)<\/Code>/)?.[1];
    const message = xml.match(/<Message>([^<]+)<\/Message>/)?.[1]?.trim();

    // A missing Authorization argument may also produce this specific HTTP 400.
    // Do not accept an unrelated 400 error as proof that access was denied.
    const authorizationError =
      result.status === 400 &&
      code === "InvalidArgument" &&
      /^(?:invalid argument:\s*)?authorization$/i.test(message ?? "");

    console.log("Unsigned HTTP status:", result.status);
    console.log("R2 error code:", code ?? "Unknown");
    console.log("Authorization argument rejected:", authorizationError);

    assert(
      [401, 403].includes(result.status) || authorizationError,
      "Unsigned private access denial could not be verified"
    );
    pass("Unsigned private S3 request denied");
  } catch (error) {
    failed = true;
    // Never print a raw SDK/fetch error or URL (could contain signed credentials).
    const name = error instanceof Error ? error.name : "UnknownError";
    console.error(`FAIL: ${stage} (${name})`);
    if (stage === "environment" && error instanceof Error) console.error(error.message);
  } finally {
    if (storage) {
      for (const object of cleanup) {
        try {
          await storage.delete(object);
          assert(!(await storage.exists(object)), "Object still exists");
          cleaned++;
          pass(`Delete and verify: ${object.visibility} test file`);
        } catch {
          failed = true;
          console.error(`FAIL: cleanup of ${object.visibility} test file; check object key ${object.key} in R2`);
        }
      }
    }
  }
  console.log(`Checks passed: ${passed}; test files cleaned: ${cleaned}/${cleanup.length}`);
  if (failed || passed !== 8) {
    process.exitCode = 1;
  } else {
    console.log("ALL 8 R2 STORAGE CHECKS PASSED");
  }
}

void main();
