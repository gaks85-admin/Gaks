import crypto from 'node:crypto';

export const ENCRYPTED_KEY_PREFIX_V1 = 'enc:v1:';
export const ENCRYPTED_KEY_PREFIX_V2 = 'enc:v2:';
export const ENCRYPTED_KEY_PREFIX = ENCRYPTED_KEY_PREFIX_V2;

const HKDF_SALT = Buffer.from('gaks-ai:gemini-key-at-rest:v2', 'utf8');
const HKDF_INFO = Buffer.from('aes-256-gcm', 'utf8');

function resolveEncryptionSecret(secretOverride?: string, includeLegacyCronFallback = false): string | null {
  const candidates = [
    secretOverride,
    process.env.GEMINI_KEY_ENCRYPTION_SECRET,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    ...(includeLegacyCronFallback ? [process.env.CRON_SECRET] : []),
  ];

  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return null;
}

function deriveAes256KeyV1(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

function deriveAes256KeyV2(secret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret, 'utf8'), HKDF_SALT, HKDF_INFO, 32));
}

export function isEncryptedGeminiKey(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return value.startsWith(ENCRYPTED_KEY_PREFIX_V2) || value.startsWith(ENCRYPTED_KEY_PREFIX_V1);
}

/**
 * Encrypts a user Gemini API key at rest using AES-256-GCM + HKDF-SHA256 (enc:v2:).
 * Fails closed when no server encryption secret is configured — never stores plaintext.
 * Format: enc:v2:<ivHex>:<authTagHex>:<ciphertextHex>
 */
export function encryptGeminiKey(plainKey: string, secretOverride?: string): string {
  const trimmed = String(plainKey || '').trim();
  if (!trimmed) return '';
  if (isEncryptedGeminiKey(trimmed)) return trimmed;

  const secret = resolveEncryptionSecret(secretOverride, false);
  if (!secret) {
    throw new Error(
      'Missing GEMINI_KEY_ENCRYPTION_SECRET: refusing to store Gemini API key without authenticated encryption.'
    );
  }

  const key = deriveAes256KeyV2(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(HKDF_SALT);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_KEY_PREFIX_V2}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a stored Gemini API key (supports enc:v2: HKDF envelopes, legacy enc:v1: envelopes,
 * and legacy plaintext values already persisted prior to encryption enforcement).
 */
export function decryptGeminiKey(storedValue: string | null | undefined, secretOverride?: string): string {
  if (!storedValue) return '';
  const trimmed = String(storedValue).trim();
  if (!trimmed) return '';

  if (!isEncryptedGeminiKey(trimmed)) {
    return trimmed;
  }

  const isV2 = trimmed.startsWith(ENCRYPTED_KEY_PREFIX_V2);
  const prefix = isV2 ? ENCRYPTED_KEY_PREFIX_V2 : ENCRYPTED_KEY_PREFIX_V1;
  const payload = trimmed.slice(prefix.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted Gemini key envelope');
  }

  const [ivHex, authTagHex, cipherHex] = parts;
  const secret = resolveEncryptionSecret(secretOverride, !isV2);
  if (!secret) {
    throw new Error('Missing server encryption secret required to decrypt stored Gemini API key');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  const key = isV2 ? deriveAes256KeyV2(secret) : deriveAes256KeyV1(secret);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  if (isV2) {
    decipher.setAAD(HKDF_SALT);
  }
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8').trim();
}
