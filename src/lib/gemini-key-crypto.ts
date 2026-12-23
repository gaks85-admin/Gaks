import crypto from 'node:crypto';

export const ENCRYPTED_KEY_PREFIX = 'enc:v1:';

function resolveEncryptionSecret(secretOverride?: string): string | null {
  const candidate =
    secretOverride ||
    process.env.GEMINI_KEY_ENCRYPTION_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.CRON_SECRET ||
    '';
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function deriveAes256Key(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
}

export function isEncryptedGeminiKey(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_KEY_PREFIX);
}

/**
 * Encrypts a user Gemini API key at rest using AES-256-GCM when a server secret is configured.
 * Format: enc:v1:<ivHex>:<authTagHex>:<ciphertextHex>
 */
export function encryptGeminiKey(plainKey: string, secretOverride?: string): string {
  const trimmed = String(plainKey || '').trim();
  if (!trimmed) return '';
  if (isEncryptedGeminiKey(trimmed)) return trimmed;

  const secret = resolveEncryptionSecret(secretOverride);
  if (!secret) {
    console.warn('[Gemini Key Crypto] No server encryption secret configured (GEMINI_KEY_ENCRYPTION_SECRET / SUPABASE_SERVICE_ROLE_KEY); storing credential without envelope encryption.');
    return trimmed;
  }

  const key = deriveAes256Key(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${ENCRYPTED_KEY_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts a stored Gemini API key (or passes through legacy plaintext keys safely).
 */
export function decryptGeminiKey(storedValue: string | null | undefined, secretOverride?: string): string {
  if (!storedValue) return '';
  const trimmed = String(storedValue).trim();
  if (!trimmed) return '';

  if (!isEncryptedGeminiKey(trimmed)) {
    return trimmed;
  }

  const payload = trimmed.slice(ENCRYPTED_KEY_PREFIX.length);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted Gemini key envelope');
  }

  const [ivHex, authTagHex, cipherHex] = parts;
  const secret = resolveEncryptionSecret(secretOverride);
  if (!secret) {
    throw new Error('Missing server encryption secret required to decrypt stored Gemini API key');
  }

  const key = deriveAes256Key(secret);
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8').trim();
}
