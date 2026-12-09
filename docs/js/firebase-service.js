/**
 * Firebase Firestore Client Service (Modular SDK v11 via CDN)
 * ===========================================================
 * Reads public job board snapshots (`job_board/meta` + `job_chunks/*`)
 * and reads/writes encrypted private PIN vaults (`private_vaults/{vaultId}`).
 */

import { initializeApp, getApps, deleteApp } from "https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  deleteDoc,
} from "https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js";

import {
  deriveVaultSecrets,
  encryptVaultPayload,
  decryptVaultPayload,
} from "./crypto-vault.js";

const LOCAL_FIREBASE_KEY = "jf_firebase_override";

let _db = null;
let _activeConfigKey = "";

export function getFirebaseConfig() {
  const base = (window.JOBFINDER_CONFIG && window.JOBFINDER_CONFIG.firebase) || {};
  let override = {};
  try {
    const raw = localStorage.getItem(LOCAL_FIREBASE_KEY);
    if (raw) override = JSON.parse(raw);
  } catch {
    override = {};
  }
  const merged = { ...base, ...override };
  return merged;
}

export function saveFirebaseOverride(configObj) {
  localStorage.setItem(LOCAL_FIREBASE_KEY, JSON.stringify(configObj));
  _db = null;
  _activeConfigKey = "";
}

export function clearFirebaseOverride() {
  localStorage.removeItem(LOCAL_FIREBASE_KEY);
  _db = null;
  _activeConfigKey = "";
}

export function isFirebaseConfigured() {
  const cfg = getFirebaseConfig();
  return Boolean(cfg && cfg.apiKey && cfg.projectId);
}

async function getDb() {
  const cfg = getFirebaseConfig();
  if (!cfg.apiKey || !cfg.projectId) {
    throw new Error("Firebase is not configured yet.");
  }
  const key = JSON.stringify(cfg);
  if (_db && _activeConfigKey === key) {
    return _db;
  }

  for (const app of getApps()) {
    await deleteApp(app);
  }
  const app = initializeApp(cfg);
  _db = getFirestore(app);
  _activeConfigKey = key;
  return _db;
}

/**
 * Fetch the latest job snapshot from Firestore (`job_board/meta` + chunks).
 * Uses only ~1 + N_chunks Firestore reads per full page load!
 */
export async function fetchLatestJobBoard() {
  const db = await getDb();
  const metaSnap = await getDoc(doc(db, "job_board", "meta"));

  if (!metaSnap.exists()) {
    return {
      empty: true,
      isExpired: false,
      meta: null,
      jobs: [],
    };
  }

  const meta = metaSnap.data();
  const expiresAtMs = meta.expires_at ? new Date(meta.expires_at).getTime() : null;
  const isExpired = Boolean(expiresAtMs && !Number.isNaN(expiresAtMs) && Date.now() > expiresAtMs);
  const chunkCount = Number(meta.chunk_count || 0);

  if (chunkCount <= 0) {
    return {
      empty: true,
      isExpired,
      meta,
      jobs: [],
    };
  }

  const chunkPromises = [];
  for (let i = 0; i < chunkCount; i++) {
    chunkPromises.push(getDoc(doc(db, "job_chunks", `chunk_${i}`)));
  }
  const chunkSnaps = await Promise.all(chunkPromises);

  const jobs = [];
  for (const snap of chunkSnaps) {
    if (snap.exists()) {
      const data = snap.data();
      if (Array.isArray(data?.jobs)) {
        jobs.push(...data.jobs);
      }
    }
  }

  return {
    empty: jobs.length === 0,
    isExpired,
    meta,
    jobs,
  };
}

/**
 * Unlock or initialize a PIN-protected private vault in Firestore.
 */
export async function openPrivateVault(pin) {
  const db = await getDb();
  const { vaultId, aesKey } = await deriveVaultSecrets(pin);
  const ref = doc(db, "private_vaults", vaultId);
  const snap = await getDoc(ref);

  if (!snap.exists()) {
    return {
      exists: false,
      vaultId,
      aesKey,
      data: {
        applied_jobs: [],
        created_at: new Date().toISOString(),
      },
    };
  }

  const decrypted = await decryptVaultPayload(aesKey, snap.data());
  return {
    exists: true,
    vaultId,
    aesKey,
    data: {
      applied_jobs: Array.isArray(decrypted.applied_jobs) ? decrypted.applied_jobs : [],
      created_at: decrypted.created_at || new Date().toISOString(),
    },
  };
}

/**
 * Encrypt and persist private vault data to Firestore.
 */
export async function savePrivateVault(vaultId, aesKey, data) {
  const db = await getDb();
  const encrypted = await encryptVaultPayload(aesKey, data);
  await setDoc(doc(db, "private_vaults", vaultId), encrypted);
  return encrypted.updated_at;
}

/**
 * Change PIN: save encrypted data under new PIN vault and remove old vault doc.
 */
export async function rekeyPrivateVault(oldVaultId, newPin, data) {
  const db = await getDb();
  const { vaultId: newVaultId, aesKey: newAesKey } = await deriveVaultSecrets(newPin);
  const encrypted = await encryptVaultPayload(newAesKey, data);
  await setDoc(doc(db, "private_vaults", newVaultId), encrypted);
  if (oldVaultId && oldVaultId !== newVaultId) {
    await deleteDoc(doc(db, "private_vaults", oldVaultId));
  }
  return { vaultId: newVaultId, aesKey: newAesKey, updated_at: encrypted.updated_at };
}
