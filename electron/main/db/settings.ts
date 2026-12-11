import { DEFAULT_SETTINGS, DEFAULT_SHOP, LOCKED_SHOP_FIELDS } from '../../../shared/defaults';
import type { AppSettings } from '../../../shared/types';
import { getDb } from './connection';

const SETTINGS_KEY = 'app_settings';
const OWNER_PIN_HASH_KEY = 'owner_pin_hash';

export function getOwnerPinHash(): string | null {
  const row = getDb()
    .prepare<[string]>(`SELECT value FROM settings WHERE key = ?`)
    .get(OWNER_PIN_HASH_KEY) as { value: string } | undefined;
  return row && row.value ? row.value : null;
}

export function setOwnerPinHash(hash: string): void {
  getDb()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(OWNER_PIN_HASH_KEY, hash);
}

/** Deep-merges stored settings over the defaults so new keys appear after an upgrade. */
function mergeSettings(stored: unknown): AppSettings {
  const base: AppSettings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  if (!stored || typeof stored !== 'object') return base;

  const source = stored as Partial<AppSettings>;
  const shop = { ...base.shop, ...(source.shop ?? {}) };

  // The business identity is locked. Anything stored for these keys — from an
  // older build, a restored backup, or an edited database — is overwritten with
  // the compiled-in values, so a bill can never be printed under wrong details.
  for (const field of LOCKED_SHOP_FIELDS) {
    (shop as Record<string, unknown>)[field] = DEFAULT_SHOP[field];
  }

  return {
    shop,
    googleDrive: { ...base.googleDrive, ...(source.googleDrive ?? {}) },
    whatsapp: { ...base.whatsapp, ...(source.whatsapp ?? {}) },
  };
}

export function getSettings(): AppSettings {
  const row = getDb()
    .prepare<[string]>(`SELECT value FROM settings WHERE key = ?`)
    .get(SETTINGS_KEY) as { value: string } | undefined;

  if (!row) return mergeSettings(null);

  try {
    return mergeSettings(JSON.parse(row.value));
  } catch {
    // A corrupted blob must never stop the shop from billing.
    return mergeSettings(null);
  }
}

export function saveSettings(settings: AppSettings): AppSettings {
  const merged = mergeSettings(settings);
  getDb()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(SETTINGS_KEY, JSON.stringify(merged));
  return merged;
}

export function getSyncValue(key: string): string | null {
  const row = getDb()
    .prepare<[string]>(`SELECT value FROM sync_state WHERE key = ?`)
    .get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

export function setSyncValue(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
    )
    .run(key, value);
}

const UNSYNCED_CHANGES_KEY = 'unsynced_changes';

export function markSyncDirty(): void {
  getDb()
    .prepare(
      `INSERT INTO sync_state (key, value, updated_at) VALUES (?, '1', datetime('now'))
       ON CONFLICT(key) DO UPDATE SET
         value = CAST(COALESCE(NULLIF(CAST(value AS INTEGER), 0), CAST(value AS INTEGER)) + 1 AS TEXT),
         updated_at = datetime('now')`,
    )
    .run(UNSYNCED_CHANGES_KEY);
}

export function getDirtyChangeCount(): number {
  const raw = getSyncValue(UNSYNCED_CHANGES_KEY);
  const parsed = raw ? Number.parseInt(raw, 10) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function clearDirtyChanges(syncedUpTo?: number): void {
  if (typeof syncedUpTo === 'number') {
    const remaining = Math.max(0, getDirtyChangeCount() - syncedUpTo);
    setSyncValue(UNSYNCED_CHANGES_KEY, String(remaining));
  } else {
    setSyncValue(UNSYNCED_CHANGES_KEY, '0');
  }
}

export interface CloudBackupLogEntry {
  kind: 'manual' | 'auto' | 'emergency' | 'restore';
  driveFileId: string;
  fileName: string;
  checksum: string;
  sizeBytes: number;
  invoiceCount: number;
  customerCount: number;
  verified: boolean;
}

export function recordCloudBackup(entry: CloudBackupLogEntry): void {
  getDb()
    .prepare(
      `INSERT INTO cloud_backups
        (kind, drive_file_id, file_name, checksum, size_bytes, invoice_count, customer_count, verified)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.kind,
      entry.driveFileId,
      entry.fileName,
      entry.checksum,
      entry.sizeBytes,
      entry.invoiceCount,
      entry.customerCount,
      entry.verified ? 1 : 0,
    );
}
