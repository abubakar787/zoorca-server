import { getStorageConfig } from "../../config/storage-env.js";
import type { StorageProvider } from "./storage.interface.js";
import { R2StorageProvider } from "./r2.provider.js";

let provider: StorageProvider | undefined;

// One initialized provider per process. Add a new adapter here for a future VPS.
// Cloudinary/VPS choices are intentionally not implemented yet.
export const getStorageProvider = (): StorageProvider => {
  if (!provider) provider = new R2StorageProvider(getStorageConfig());
  return provider;
};
