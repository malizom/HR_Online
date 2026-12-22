/**
 * Document storage (doc 01 §8 "Documents"). One container per firm; path <personId>/<docId>.<ext>.
 * STORAGE_DRIVER=azure uses Blob Storage with the managed identity (AZURE_STORAGE_ACCOUNT_URL);
 * otherwise files go to UPLOAD_DIR (development and CI only).
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient } from "@azure/storage-blob";

export const ALLOWED_MIME = new Set(["application/pdf", "image/jpeg", "image/png"]);
export const MAX_BYTES = 10 * 1024 * 1024;
const EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };

const containerFor = (firmId: string) => `firm-${firmId}`;

let blob: BlobServiceClient | null = null;
const azure = () => (blob ??= new BlobServiceClient(process.env.AZURE_STORAGE_ACCOUNT_URL!, new DefaultAzureCredential()));
const useAzure = () => process.env.STORAGE_DRIVER === "azure";
const localRoot = () => path.resolve(process.env.UPLOAD_DIR || "./uploads");

/** U8: the declared type must match the file's own leading bytes, so a renamed file cannot pass as a document. */
const SIGNATURES: Record<string, number[][]> = {
  "application/pdf": [[0x25, 0x50, 0x44, 0x46, 0x2d]],                       // %PDF-
  "image/jpeg": [[0xff, 0xd8, 0xff]],
  "image/png": [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
};
export function matchesSignature(bytes: Buffer, mime: string): boolean {
  return (SIGNATURES[mime] ?? []).some(sig => bytes.length >= sig.length && sig.every((b, i) => bytes[i] === b));
}

export interface Stored { blobPath: string; sha256: string; size: number; mime: string }

export async function putDocument(firmId: string, personId: string, file: File): Promise<Stored> {
  if (!ALLOWED_MIME.has(file.type)) throw new UserError("Only PDF, JPG or PNG files are accepted.");
  if (file.size > MAX_BYTES) throw new UserError("Files must be 10 MB or smaller.");
  const bytes = Buffer.from(await file.arrayBuffer());
  if (!matchesSignature(bytes, file.type)) throw new UserError("That file is not a real PDF, JPG or PNG. Save or export it again and upload the new copy.");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const blobPath = `${personId}/${crypto.randomUUID()}.${EXT[file.type]}`;
  await putBytes(firmId, blobPath, bytes, file.type);
  return { blobPath, sha256, size: file.size, mime: file.type };
}

export async function putBytes(firmId: string, blobPath: string, bytes: Buffer, mime: string) {
  if (useAzure()) {
    const c = azure().getContainerClient(containerFor(firmId));
    await c.createIfNotExists();
    await c.getBlockBlobClient(blobPath).uploadData(bytes, { blobHTTPHeaders: { blobContentType: mime } });
  } else {
    const abs = path.join(localRoot(), containerFor(firmId), blobPath);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, bytes);
  }
}

export async function getBytes(firmId: string, blobPath: string): Promise<Buffer> {
  if (blobPath.includes("..")) throw new Error("Invalid path");
  if (useAzure()) return azure().getContainerClient(containerFor(firmId)).getBlockBlobClient(blobPath).downloadToBuffer();
  return readFile(path.join(localRoot(), containerFor(firmId), blobPath));
}

/** ADR-14: remove a stored file when its record is purged. A file that is already gone is not an error, so a retry is safe. */
export async function deleteBytes(firmId: string, blobPath: string) {
  if (blobPath.includes("..")) throw new Error("Invalid path");
  if (useAzure()) await azure().getContainerClient(containerFor(firmId)).getBlockBlobClient(blobPath).deleteIfExists({ deleteSnapshots: "include" });
  else await rm(path.join(localRoot(), containerFor(firmId), blobPath), { force: true });
}

/** An error whose message is safe to show the user. */
export class UserError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
