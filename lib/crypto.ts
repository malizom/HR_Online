/**
 * Application-layer encryption for class S fields (doc 01 §4 "Sensitive fields", doc 02 §1).
 * AES-256-GCM with a per-firm data key derived from the master key via HKDF.
 * Local/dev: master key from DATA_ENCRYPTION_KEY (base64, 32 bytes). Azure: unwrapped from Key Vault at startup (S0-5).
 * Format: [1 byte version][12 byte IV][16 byte tag][ciphertext]
 */
import crypto from "node:crypto";

const VERSION = 1;

function masterKey(): Buffer {
  const b64 = process.env.DATA_ENCRYPTION_KEY;
  if (!b64) throw new Error("DATA_ENCRYPTION_KEY is not set");
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) throw new Error("DATA_ENCRYPTION_KEY must be 32 bytes (base64)");
  return key;
}

function firmKey(firmId: string, purpose: "enc" | "mac"): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", masterKey(), Buffer.from(firmId), Buffer.from(`pp-${purpose}-v${VERSION}`), 32));
}

export function encrypt(firmId: string, plaintext: string): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", firmKey(firmId, "enc"), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), ct]);
}

export function decrypt(firmId: string, blob: Buffer): string {
  if (blob[0] !== VERSION) throw new Error("Unsupported ciphertext version");
  const iv = blob.subarray(1, 13), tag = blob.subarray(13, 29), ct = blob.subarray(29);
  const d = crypto.createDecipheriv("aes-256-gcm", firmKey(firmId, "enc"), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}

/** Deterministic lookup hash (e.g. find a person by ID number) without storing the value in clear. */
export function lookupHash(firmId: string, value: string): Buffer {
  return crypto.createHmac("sha256", firmKey(firmId, "mac")).update(value.replace(/\s+/g, "").toUpperCase()).digest();
}

/** Hash for IPs and other telemetry identifiers — never stored raw. */
export const hashIdentifier = (v: string | null | undefined) =>
  v ? crypto.createHash("sha256").update(v).digest("hex").slice(0, 32) : null;

/**
 * A signed, expiring token (R2: approve or decline from an email). The payload is readable but cannot be altered:
 * it is signed with a key derived for this firm and this purpose only, so a token from one firm or for another
 * purpose never verifies.
 */
export function signToken(firmId: string, purpose: string, payload: Record<string, unknown>, ttlSeconds: number): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })).toString("base64url");
  const mac = crypto.createHmac("sha256", firmKey(firmId, "mac")).update(`token:${purpose}:${body}`).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyToken<T extends Record<string, unknown>>(firmId: string, purpose: string, token: string): (T & { exp: number }) | null {
  const [body, mac, extra] = String(token ?? "").split(".");
  if (!body || !mac || extra !== undefined) return null;
  const want = crypto.createHmac("sha256", firmKey(firmId, "mac")).update(`token:${purpose}:${body}`).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp: number };
    return typeof p.exp === "number" && p.exp >= Math.floor(Date.now() / 1000) ? p : null;
  } catch { return null; }
}
