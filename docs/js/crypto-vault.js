/**
 * Client-Side PBKDF2 + AES-256-GCM Encryption for Private PIN Vault
 * ===================================================================
 * - Never sends or stores the plaintext PIN anywhere.
 * - Derives a deterministic Firestore document ID (`vaultId`) and an
 *   AES-256-GCM encryption key (`aesKey`) directly from the user's PIN.
 * - Enables cross-device sync in Firebase Firestore while keeping all
 *   applied-job records encrypted end-to-end in the browser.
 */

const ITERATIONS = 120_000;
const ID_SALT = "jobfinder-private-vault-id-v1";
const KEY_SALT = "jobfinder-private-vault-aes-v1";

function toBase64(uint8) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < uint8.length; i += chunkSize) {
    binary += String.fromCharCode(...uint8.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function fromBase64(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toHex(uint8) {
  return Array.from(uint8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function deriveVaultSecrets(pin) {
  if (!pin || String(pin).trim().length < 4) {
    throw new Error("PIN must be at least 4 characters.");
  }
  if (!window.crypto?.subtle) {
    throw new Error("Web Crypto API requires HTTPS or localhost.");
  }

  const encoder = new TextEncoder();
  const baseKey = await window.crypto.subtle.importKey(
    "raw",
    encoder.encode(String(pin).trim()),
    "PBKDF2",
    false,
    ["deriveBits", "deriveKey"]
  );

  const idBits = await window.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: encoder.encode(ID_SALT),
      iterations: ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    256
  );

  const aesKey = await window.crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: encoder.encode(KEY_SALT),
      iterations: ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );

  return {
    vaultId: toHex(new Uint8Array(idBits)),
    aesKey,
  };
}

export async function encryptVaultPayload(aesKey, payloadObj) {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(payloadObj));
  const cipherBuf = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    encoded
  );

  return {
    version: 1,
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(cipherBuf)),
    updated_at: new Date().toISOString(),
  };
}

export async function decryptVaultPayload(aesKey, docData) {
  if (!docData?.iv || !docData?.ciphertext) {
    throw new Error("Invalid encrypted vault format.");
  }
  const iv = fromBase64(docData.iv);
  const ciphertext = fromBase64(docData.ciphertext);

  try {
    const plainBuf = await window.crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      aesKey,
      ciphertext
    );
    const jsonText = new TextDecoder().decode(plainBuf);
    return JSON.parse(jsonText);
  } catch {
    throw new Error("Incorrect PIN or corrupted vault data.");
  }
}
