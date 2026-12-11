/**
 * Private TridentCrew helper for generating one-time offline Owner PIN reset
 * response codes from a shop's 8-character Challenge Code.
 *
 * Usage (on TridentCrew's own machine — NOT shipped in the client installer):
 *   node scripts/owner-reset-code.mjs K7P9-M3WX
 */
import crypto from 'node:crypto';

const RESET_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const DEVELOPER_RESET_SECRET = 'TC-PREM-JEWELLERS-OFFLINE-RESET-2026-V1';

const input = process.argv[2] ?? '';
const normalized = input.replace(/[^0-9A-Za-z]/g, '').toUpperCase();

if (normalized.length !== 8) {
  console.error('Usage: node scripts/owner-reset-code.mjs <8-CHAR-CHALLENGE>');
  process.exit(1);
}

const digest = crypto.createHmac('sha256', DEVELOPER_RESET_SECRET).update(normalized).digest();
let chars = '';
for (let i = 0; i < 8; i += 1) {
  chars += RESET_ALPHABET[digest[i] % RESET_ALPHABET.length];
}

console.log(`${chars.slice(0, 4)}-${chars.slice(4, 8)}`);
