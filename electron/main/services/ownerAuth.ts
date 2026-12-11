/**
 * Owner Mode authentication, stealth session lock, and offline HMAC reset.
 *
 * Pure Node.js (`node:crypto`) — zero Electron or native SQLite imports so
 * unit tests run directly under `node --test`. The Electron main process wires
 * SQLite persistence via `configureOwnerPinStore()`.
 */

import crypto from 'node:crypto';
import type { OwnerResetChallenge, OwnerStatus } from '../../../shared/types';

/**
 * Temporary default Owner PIN used until the owner sets their own in Owner Mode.
 * Change this value before final production packaging if desired.
 */
export const DEFAULT_OWNER_PIN = '172003';

export const OWNER_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const RESET_CHALLENGE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_PIN_FAILURES = 5;
export const PIN_COOLDOWN_MS = 30 * 1000;
export const MAX_CHALLENGE_ATTEMPTS = 5;

const RESET_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const DEVELOPER_RESET_SECRET = 'TC-PREM-JEWELLERS-OFFLINE-RESET-2026-V1';

export interface OwnerPinStore {
  readHash(): string | null;
  writeHash(hash: string): void;
}

let pinStore: OwnerPinStore | null = null;

export function configureOwnerPinStore(store: OwnerPinStore): void {
  pinStore = store;
}

function getStore(override?: OwnerPinStore): OwnerPinStore {
  const target = override ?? pinStore;
  if (!target) {
    throw new Error('Owner PIN store is not configured.');
  }
  return target;
}

type StatusListener = (status: OwnerStatus) => void;
const statusListeners = new Set<StatusListener>();

let unlocked = false;
let expiresAt = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let pinFailures = 0;
let cooldownUntil = 0;

interface ActiveChallenge {
  normalized: string;
  expiresAt: number;
  attempts: number;
}
let activeChallenge: ActiveChallenge | null = null;

export function onOwnerStatusChange(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

function emitStatus(store?: OwnerPinStore, nowMs = Date.now()): void {
  if (statusListeners.size === 0) return;
  try {
    const status = getOwnerStatus(store, nowMs);
    for (const listener of statusListeners) {
      listener(status);
    }
  } catch {
    // Store may be unavailable during shutdown.
  }
}

function scheduleIdleLock(nowMs = Date.now()): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (!unlocked) return;
  const remaining = Math.max(1, expiresAt - nowMs);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (unlocked && Date.now() >= expiresAt) {
      unlocked = false;
      expiresAt = 0;
      emitStatus();
    }
  }, remaining);
  idleTimer.unref?.();
}

export function validatePinFormat(pin: string): string {
  if (typeof pin !== 'string' || pin.length < 4 || pin.length > 24 || /\s/.test(pin)) {
    throw new Error('Owner PIN must be 4 to 24 characters with no spaces.');
  }
  return pin;
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function hashPin(pin: string): string {
  const valid = validatePinFormat(pin);
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(valid, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPinAgainstStored(pin: string, storedHash: string | null): boolean {
  if (typeof pin !== 'string' || !pin) return false;

  if (!storedHash) {
    return crypto.timingSafeEqual(sha256(pin), sha256(DEFAULT_OWNER_PIN));
  }

  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  const expected = Buffer.from(expectedHex, 'hex');
  const actual = crypto.scryptSync(pin, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

export function verifyOwnerPin(
  pin: string,
  store?: OwnerPinStore,
  nowMs = Date.now(),
): boolean {
  if (nowMs < cooldownUntil) {
    const waitSeconds = Math.ceil((cooldownUntil - nowMs) / 1000);
    throw new Error(`Too many wrong PIN attempts. Try again in ${waitSeconds}s or use Forgot PIN?.`);
  }

  const s = getStore(store);
  const ok = verifyPinAgainstStored(pin, s.readHash());
  if (!ok) {
    pinFailures += 1;
    if (pinFailures >= MAX_PIN_FAILURES) {
      cooldownUntil = nowMs + PIN_COOLDOWN_MS;
      pinFailures = 0;
      throw new Error('Too many wrong PIN attempts. Wait 30 seconds or use Forgot PIN?.');
    }
    throw new Error('Incorrect Owner PIN.');
  }

  pinFailures = 0;
  cooldownUntil = 0;
  return true;
}

export function getOwnerStatus(store?: OwnerPinStore, nowMs = Date.now()): OwnerStatus {
  if (unlocked && nowMs >= expiresAt) {
    unlocked = false;
    expiresAt = 0;
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }
  const s = store ?? pinStore;
  return {
    unlocked,
    usingDefaultPin: s ? !s.readHash() : true,
    expiresAt: unlocked ? expiresAt : null,
  };
}

export function unlockOwnerSession(
  pin: string,
  store?: OwnerPinStore,
  nowMs = Date.now(),
): OwnerStatus {
  const s = getStore(store);
  verifyOwnerPin(pin, s, nowMs);
  unlocked = true;
  expiresAt = nowMs + OWNER_IDLE_TIMEOUT_MS;
  scheduleIdleLock(nowMs);
  const status = getOwnerStatus(s, nowMs);
  emitStatus(s, nowMs);
  return status;
}

export function lockOwnerSession(store?: OwnerPinStore): OwnerStatus {
  unlocked = false;
  expiresAt = 0;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const s = store ?? pinStore;
  const status: OwnerStatus = {
    unlocked: false,
    usingDefaultPin: s ? !s.readHash() : true,
    expiresAt: null,
  };
  emitStatus(store);
  return status;
}

export function touchOwnerSession(nowMs = Date.now()): void {
  if (!unlocked) return;
  if (nowMs >= expiresAt) {
    unlocked = false;
    expiresAt = 0;
    emitStatus(undefined, nowMs);
    return;
  }
  expiresAt = nowMs + OWNER_IDLE_TIMEOUT_MS;
  scheduleIdleLock(nowMs);
}

export function requireOwnerUnlocked(nowMs = Date.now()): void {
  if (unlocked && nowMs >= expiresAt) {
    unlocked = false;
    expiresAt = 0;
    emitStatus(undefined, nowMs);
  }
  if (!unlocked) {
    throw new Error('Owner Mode is locked. Unlock Owner Mode first.');
  }
  touchOwnerSession(nowMs);
}

export function changeOwnerPin(
  currentPin: string,
  newPin: string,
  store?: OwnerPinStore,
  nowMs = Date.now(),
): OwnerStatus {
  requireOwnerUnlocked(nowMs);
  const s = getStore(store);
  verifyOwnerPin(currentPin, s, nowMs);
  const validNew = validatePinFormat(newPin);
  s.writeHash(hashPin(validNew));
  touchOwnerSession(nowMs);
  const status = getOwnerStatus(s, nowMs);
  emitStatus(s, nowMs);
  return status;
}

// ------------------------------------------------ offline challenge-response

function normalizeCode(value: string): string {
  return String(value ?? '')
    .replace(/[^0-9A-Za-z]/g, '')
    .toUpperCase();
}

function formatCode(raw8: string): string {
  return `${raw8.slice(0, 4)}-${raw8.slice(4, 8)}`;
}

export function computeResetResponse(challenge: string): string {
  const normalized = normalizeCode(challenge);
  if (normalized.length !== 8) {
    throw new Error('Challenge code must be 8 characters.');
  }
  const digest = crypto.createHmac('sha256', DEVELOPER_RESET_SECRET).update(normalized).digest();
  let chars = '';
  for (let i = 0; i < 8; i += 1) {
    chars += RESET_ALPHABET[digest[i] % RESET_ALPHABET.length];
  }
  return formatCode(chars);
}

export function createResetChallenge(nowMs = Date.now()): OwnerResetChallenge {
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += RESET_ALPHABET[bytes[i] % RESET_ALPHABET.length];
  }
  activeChallenge = {
    normalized: raw,
    expiresAt: nowMs + RESET_CHALLENGE_TTL_MS,
    attempts: 0,
  };
  return {
    challenge: formatCode(raw),
    expiresAt: activeChallenge.expiresAt,
  };
}

export function resetPinWithChallenge(
  responseCode: string,
  newPin: string,
  store?: OwnerPinStore,
  nowMs = Date.now(),
): OwnerStatus {
  if (!activeChallenge) {
    throw new Error('No active recovery challenge. Click Forgot PIN? to generate one.');
  }
  if (nowMs >= activeChallenge.expiresAt) {
    activeChallenge = null;
    throw new Error('Recovery challenge expired. Generate a new challenge code.');
  }

  const submitted = normalizeCode(responseCode);
  const expected = normalizeCode(computeResetResponse(activeChallenge.normalized));

  const match =
    submitted.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(submitted, 'utf8'), Buffer.from(expected, 'utf8'));

  if (!match) {
    activeChallenge.attempts += 1;
    if (activeChallenge.attempts >= MAX_CHALLENGE_ATTEMPTS) {
      activeChallenge = null;
      throw new Error('Too many wrong recovery attempts. Generate a new challenge code.');
    }
    throw new Error('Incorrect recovery code.');
  }

  const s = getStore(store);
  const validNew = validatePinFormat(newPin);
  s.writeHash(hashPin(validNew));

  // Single-use: clear challenge and reset failure cooldown immediately.
  activeChallenge = null;
  pinFailures = 0;
  cooldownUntil = 0;

  unlocked = true;
  expiresAt = nowMs + OWNER_IDLE_TIMEOUT_MS;
  scheduleIdleLock(nowMs);
  const status = getOwnerStatus(s, nowMs);
  emitStatus(s, nowMs);
  return status;
}

/** Resets in-memory auth state for isolated test runs. */
export function resetOwnerAuthState(): void {
  unlocked = false;
  expiresAt = 0;
  pinFailures = 0;
  cooldownUntil = 0;
  activeChallenge = null;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}
