// Keep domain code independent of Cloudflare and AWS.
// Authorization and file validation belong in the media service, not this adapter.
export type StorageVisibility = "public" | "private";

export interface StorageObject {
  key: string;
  visibility: StorageVisibility;
}

export interface UploadObjectInput extends StorageObject {
  body: Uint8Array;
  contentType: string;
}

export interface StoredObject extends StorageObject {
  provider: string;
  size: number;
  contentType: string;
  // Private objects never have a public URL.
  publicUrl: string | null;
}

export interface StorageProvider {
  readonly name: string;
  upload(input: UploadObjectInput): Promise<StoredObject>;
  exists(object: StorageObject): Promise<boolean>;
  delete(object: StorageObject): Promise<void>;
  getPrivateDownloadUrl(key: string, expiresInSeconds?: number): Promise<string>;
}
