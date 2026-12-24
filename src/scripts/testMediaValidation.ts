import assert from "node:assert/strict";
import sharp from "sharp";
import { MAX_IMAGE_BYTES, MediaError, normalizeImage } from "../modules/media/media.validation.js";

async function main() {
  const image = await sharp({
    create: { width: 1800, height: 1200, channels: 3, background: "#781fca" },
  }).png().toBuffer();
  let passed = 0;
  const pass = (label: string) => {
    passed++;
    console.log(`PASS: ${label}`);
  };

  const product = await normalizeImage(image, "image/png", "product");
  assert.equal(product.contentType, "image/webp");
  assert.equal(product.width, 1600);
  const decoded = await sharp(product.body).metadata();
  assert.equal(decoded.format, "webp");
  assert.equal(decoded.width, 1600);
  assert.equal(decoded.exif, undefined);
  pass("Product image decoded, optimized and re-encoded");

  const profile = await normalizeImage(image, "image/png", "profile");
  assert.equal(profile.width, 512);
  assert.ok(profile.height <= 512);
  pass("Profile image resized");

  const jpeg = await sharp(image).jpeg().toBuffer();
  assert.equal((await normalizeImage(jpeg, "image/jpeg", "product")).contentType, "image/webp");
  pass("Valid JPEG accepted");

  assert.equal((await normalizeImage(product.body, "image/webp", "profile")).contentType, "image/webp");
  pass("Valid WebP accepted");

  const errorStatus = (status: number) => (error: unknown) =>
    error instanceof MediaError && error.status === status;

  await assert.rejects(normalizeImage(Buffer.from("<svg/>"), "image/svg+xml", "profile"), errorStatus(415));
  pass("SVG rejected");
  await assert.rejects(normalizeImage(Buffer.from("not an image"), "image/png", "product"), errorStatus(415));
  pass("Spoofed content rejected");
  await assert.rejects(normalizeImage(image, "image/jpeg", "profile"), errorStatus(415));
  pass("MIME mismatch rejected");
  await assert.rejects(normalizeImage(image.subarray(0, 8), "image/png", "product"), errorStatus(415));
  pass("Corrupt PNG rejected");
  await assert.rejects(normalizeImage(Buffer.alloc(MAX_IMAGE_BYTES + 1), "image/png", "profile"), errorStatus(413));
  pass("Oversize file rejected");
  await assert.rejects(normalizeImage(Buffer.alloc(0), "image/webp", "product"), errorStatus(400));
  pass("Empty file rejected");

  console.log(`ALL ${passed} MEDIA VALIDATION CHECKS PASSED`);
}

main().catch(() => {
  console.error("MEDIA VALIDATION TEST FAILED");
  process.exitCode = 1;
});
