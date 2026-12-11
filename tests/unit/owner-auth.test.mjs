import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

const {
  changeOwnerPin,
  computeResetResponse,
  createResetChallenge,
  DEFAULT_OWNER_PIN,
  getOwnerStatus,
  hashPin,
  lockOwnerSession,
  MAX_CHALLENGE_ATTEMPTS,
  MAX_PIN_FAILURES,
  OWNER_IDLE_TIMEOUT_MS,
  PIN_COOLDOWN_MS,
  requireOwnerUnlocked,
  RESET_CHALLENGE_TTL_MS,
  resetOwnerAuthState,
  resetPinWithChallenge,
  unlockOwnerSession,
  validatePinFormat,
  verifyPinAgainstStored,
} = await import('../../dist-electron/electron/main/services/ownerAuth.js');

function memoryStore(initial = null) {
  let value = initial;
  return {
    readHash: () => value,
    writeHash: (next) => {
      value = next;
    },
  };
}

afterEach(() => {
  resetOwnerAuthState();
});

test('temp default PIN 172003 unlocks initially and flags usingDefaultPin', () => {
  assert.equal(DEFAULT_OWNER_PIN, '172003');
  const store = memoryStore();
  assert.equal(getOwnerStatus(store, 1000).unlocked, false);
  assert.equal(getOwnerStatus(store, 1000).usingDefaultPin, true);

  const status = unlockOwnerSession('172003', store, 1000);
  assert.equal(status.unlocked, true);
  assert.equal(status.usingDefaultPin, true);
});

test('wrong PIN is rejected and 5 failures trigger a 30s cooldown', () => {
  const store = memoryStore();
  for (let i = 0; i < MAX_PIN_FAILURES - 1; i += 1) {
    assert.throws(() => unlockOwnerSession('000000', store, 1000), /Incorrect Owner PIN/);
  }
  assert.throws(() => unlockOwnerSession('000000', store, 1000), /Wait 30 seconds/);
  assert.throws(() => unlockOwnerSession('172003', store, 2000), /Too many wrong PIN attempts/);

  // Succeeds once cooldown expires
  const ok = unlockOwnerSession('172003', store, 1000 + PIN_COOLDOWN_MS + 1);
  assert.equal(ok.unlocked, true);
});

test('changing the PIN stores a salted scrypt hash and invalidates default PIN', () => {
  const store = memoryStore();
  unlockOwnerSession('172003', store, 1000);
  const next = changeOwnerPin('172003', '998877', store, 2000);

  assert.equal(next.usingDefaultPin, false);
  assert.ok(store.readHash().startsWith('scrypt$'));
  assert.equal(verifyPinAgainstStored('172003', store.readHash()), false);
  assert.equal(verifyPinAgainstStored('998877', store.readHash()), true);

  lockOwnerSession(store);
  assert.throws(() => unlockOwnerSession('172003', store, 3000), /Incorrect Owner PIN/);
  assert.equal(unlockOwnerSession('998877', store, 3000).unlocked, true);
});

test('PIN format rejects short or whitespace-containing PINs', () => {
  assert.throws(() => validatePinFormat('123'), /4 to 24/);
  assert.throws(() => validatePinFormat('12 34'), /no spaces/);
  assert.equal(validatePinFormat('172003'), '172003');
  assert.notEqual(hashPin('172003'), hashPin('172003'), 'salted hashes differ');
});

test('owner session auto-locks after idle timeout', () => {
  const store = memoryStore();
  unlockOwnerSession('172003', store, 1000);
  requireOwnerUnlocked(1000 + 5000);

  // Exceed idle timeout
  assert.throws(
    () => requireOwnerUnlocked(1000 + 5000 + OWNER_IDLE_TIMEOUT_MS + 1),
    /Owner Mode is locked/,
  );
  assert.equal(getOwnerStatus(store, 1000 + 5000 + OWNER_IDLE_TIMEOUT_MS + 1).unlocked, false);
});

test('offline challenge-response resets PIN, unlocks, and cannot be replayed', () => {
  const store = memoryStore(hashPin('1111'));
  const { challenge } = createResetChallenge(5000);
  assert.match(challenge, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);

  const response = computeResetResponse(challenge);
  const status = resetPinWithChallenge(response.toLowerCase().replace('-', ''), '556677', store, 6000);
  assert.equal(status.unlocked, true);
  assert.equal(status.usingDefaultPin, false);
  assert.equal(verifyPinAgainstStored('556677', store.readHash()), true);

  // Replay fails because challenge is single-use
  assert.throws(() => resetPinWithChallenge(response, '9999', store, 7000), /No active recovery challenge/);
});

test('expired or brute-forced recovery challenge is rejected and invalidated', () => {
  const store = memoryStore();
  const { challenge } = createResetChallenge(1000);
  const response = computeResetResponse(challenge);

  assert.throws(
    () => resetPinWithChallenge(response, '2222', store, 1000 + RESET_CHALLENGE_TTL_MS + 1),
    /expired/i,
  );

  createResetChallenge(2000);
  for (let i = 0; i < MAX_CHALLENGE_ATTEMPTS - 1; i += 1) {
    assert.throws(() => resetPinWithChallenge('AAAA-AAAA', '2222', store, 2100), /Incorrect recovery code/);
  }
  assert.throws(() => resetPinWithChallenge('AAAA-AAAA', '2222', store, 2200), /Too many wrong recovery/);
  assert.throws(() => resetPinWithChallenge(response, '2222', store, 2300), /No active recovery challenge/);
});
