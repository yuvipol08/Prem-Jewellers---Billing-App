import crypto from 'node:crypto';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { DEFAULT_SETTINGS } from '../../../shared/defaults';
import type { AppSettings, Customer, Invoice } from '../../../shared/types';
import { backupDatabaseToFile, getDb, swapDatabaseFile } from './connection';
import { listCustomers, saveCustomer } from './customers';
import { getInvoice, getInvoiceByNumber, listInvoices, saveInvoice } from './invoices';
import { getOwnerPinHash, getSettings, saveSettings, setOwnerPinHash } from './settings';

export const SNAPSHOT_VERSION = 1;

export interface Snapshot {
  version: number;
  createdAt: string;
  shopName: string;
  customers: Customer[];
  invoices: Invoice[];
  settings: AppSettings;
}

/** Strips every secret out of a settings object before it can leave the device. */
function withoutCredentials(settings: AppSettings): AppSettings {
  return {
    ...settings,
    googleDrive: {
      ...settings.googleDrive,
      clientSecret: '',
      refreshToken: '',
    },
    whatsapp: { ...settings.whatsapp, accessToken: '' },
  };
}

/**
 * Reads every record out of the local store. Used by every backup path.
 *
 * Settings are ALWAYS stripped of credentials — a snapshot is something that
 * gets written to a file or uploaded, so it must never be able to carry the
 * Google Drive OAuth secrets or the WhatsApp token, whatever the caller asks for.
 */
export function createSnapshot(includeSettings = true): Snapshot {
  const settings = getSettings();
  const customers = listCustomers('', 1_000_000);
  const invoiceRows = listInvoices({ limit: 1_000_000 });
  const invoices = invoiceRows
    .map((row) => getInvoice(row.id))
    .filter((invoice): invoice is Invoice => invoice !== null);

  return {
    version: SNAPSHOT_VERSION,
    createdAt: new Date().toISOString(),
    shopName: settings.shop.shopName,
    customers,
    invoices,
    settings: withoutCredentials(includeSettings ? settings : DEFAULT_SETTINGS),
  };
}

/** Counts invoices touched since a timestamp, without loading a single row of data. */
export function countInvoicesChangedSince(isoTimestamp: string | null): number {
  const db = getDb();
  if (!isoTimestamp) {
    return (db.prepare(`SELECT COUNT(*) AS c FROM invoices`).get() as { c: number }).c;
  }
  const row = db
    .prepare<[string]>(`SELECT COUNT(*) AS c FROM invoices WHERE julianday(updated_at) > julianday(?)`)
    .get(isoTimestamp) as { c: number };
  return row.c;
}

export interface RestoreCounts {
  invoices: number;
  customers: number;
}

/**
 * Merges a snapshot back in.
 *
 * Customers match on mobile number and invoices on invoice number, so restoring
 * the same backup twice is idempotent rather than doubling the books.
 */
export function restoreSnapshot(snapshot: Snapshot, options: { settings?: boolean } = {}): RestoreCounts {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.invoices)) {
    throw new Error('This file is not a valid Prem Jewellers backup.');
  }
  if (snapshot.version > SNAPSHOT_VERSION) {
    throw new Error(
      `This backup was made by a newer version of the app (v${snapshot.version}). Update the app first.`,
    );
  }

  const db = getDb();
  const counts: RestoreCounts = { invoices: 0, customers: 0 };

  // Old id -> new id, so restored invoices stay attached to their customer.
  const customerIdMap = new Map<number, number>();

  const run = db.transaction(() => {
    for (const customer of snapshot.customers ?? []) {
      const originalId = customer.id;
      const saved = saveCustomer({ ...customer, id: undefined });
      if (originalId && saved.id) customerIdMap.set(originalId, saved.id);
      counts.customers += 1;
    }

    for (const invoice of snapshot.invoices) {
      const existing = getInvoiceByNumber(invoice.invoiceNo);
      const mappedCustomerId =
        invoice.customerId && customerIdMap.has(invoice.customerId)
          ? customerIdMap.get(invoice.customerId)!
          : null;

      saveInvoice({
        ...invoice,
        id: existing?.id,
        customerId: mappedCustomerId,
        items: invoice.items.map((item) => ({ ...item, id: undefined })),
      });
      counts.invoices += 1;
    }

    if (options.settings && snapshot.settings) {
      const current = getSettings();
      saveSettings({
        ...snapshot.settings,
        // Never overwrite live credentials with the blanked-out backup copy.
        googleDrive: {
          ...snapshot.settings.googleDrive,
          clientSecret: current.googleDrive.clientSecret,
          refreshToken: current.googleDrive.refreshToken,
        },
        whatsapp: {
          ...snapshot.settings.whatsapp,
          accessToken: current.whatsapp.accessToken,
        },
      });
    }
  });

  run();
  return counts;
}

export interface ExportedDatabaseInfo {
  filePath: string;
  checksum: string;
  sizeBytes: number;
  invoiceCount: number;
  customerCount: number;
}

/**
 * Produces a standalone, unencrypted SQLite `.db` copy at `destPath` with all
 * local credentials scrubbed and free pages vacuumed.
 */
export async function exportCleanDatabaseFile(destPath: string): Promise<ExportedDatabaseInfo> {
  await backupDatabaseToFile(destPath);

  const settings = withoutCredentials(getSettings());
  const tempDb = new Database(destPath);
  let invoiceCount = 0;
  let customerCount = 0;

  try {
    tempDb.pragma('secure_delete = ON');
    tempDb
      .prepare(
        `INSERT INTO settings (key, value) VALUES ('app_settings', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(JSON.stringify(settings));
    tempDb.prepare(`DELETE FROM settings WHERE key = 'owner_pin_hash'`).run();
    tempDb.prepare(`DELETE FROM sync_state`).run();
    tempDb.exec('VACUUM');

    invoiceCount = (tempDb.prepare(`SELECT COUNT(*) AS c FROM invoices`).get() as { c: number }).c;
    customerCount = (tempDb.prepare(`SELECT COUNT(*) AS c FROM customers`).get() as { c: number }).c;
  } finally {
    tempDb.close();
  }

  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${destPath}${suffix}`;
    if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
  }

  const bytes = fs.readFileSync(destPath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    filePath: destPath,
    checksum: sha256,
    sizeBytes: bytes.length,
    invoiceCount,
    customerCount,
  };
}

/** Validates that a downloaded `.db` file is a healthy Prem Jewellers SQLite database. */
export function validateDatabaseFile(filePath: string): RestoreCounts {
  if (!fs.existsSync(filePath)) {
    throw new Error('Downloaded backup file could not be found.');
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const read = fs.readSync(fd, header, 0, 16, 0);
    if (read < 16 || header.toString('utf8', 0, 15) !== 'SQLite format 3') {
      throw new Error('The downloaded cloud file is not a valid SQLite database.');
    }
  } finally {
    fs.closeSync(fd);
  }

  const checkDb = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const integrity = checkDb.pragma('integrity_check', { simple: true }) as string;
    if (integrity !== 'ok') {
      throw new Error(`Downloaded database failed integrity check: ${integrity}`);
    }

    const tables = checkDb
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as { name: string }[];
    const tableSet = new Set(tables.map((t) => t.name));
    for (const required of ['customers', 'invoices', 'invoice_items', 'settings']) {
      if (!tableSet.has(required)) {
        throw new Error(`Downloaded database is missing required table "${required}".`);
      }
    }

    const invoices = (checkDb.prepare(`SELECT COUNT(*) AS c FROM invoices`).get() as { c: number }).c;
    const customers = (checkDb.prepare(`SELECT COUNT(*) AS c FROM customers`).get() as { c: number }).c;
    return { invoices, customers };
  } finally {
    checkDb.close();
  }
}

/**
 * Restores a validated `.db` file as the active local database while preserving
 * this machine's Google Drive and WhatsApp credentials.
 */
export function restoreDatabaseFile(sourcePath: string): RestoreCounts {
  const counts = validateDatabaseFile(sourcePath);
  const current = getSettings();
  const currentOwnerPinHash = getOwnerPinHash();

  swapDatabaseFile(sourcePath);

  const restored = getSettings();
  saveSettings({
    ...restored,
    googleDrive: {
      ...current.googleDrive,
      folderName: restored.googleDrive.folderName || current.googleDrive.folderName,
    },
    whatsapp: {
      ...restored.whatsapp,
      accessToken: current.whatsapp.accessToken,
    },
  });

  if (currentOwnerPinHash) {
    setOwnerPinHash(currentOwnerPinHash);
  }

  return counts;
}

/**
 * Removes every business record from this device, unrecoverably.
 *
 * A plain DELETE only marks pages free — the old rows stay legible in the file
 * and can be carved straight back out of it, which would defeat the whole point
 * of the emergency wipe. The order here was established by testing the raw
 * database bytes after each step:
 *
 *   1. secure_delete zeroes page content as it is released, rather than just
 *      unlinking it.
 *   2. The deletes run in one transaction so a crash cannot half-clear the books.
 *   3. VACUUM rebuilds the file so freed pages are gone and the file shrinks.
 *   4. The final checkpoint is essential: under WAL the VACUUM's output lands in
 *      the write-ahead log, so without folding it back and truncating, the old
 *      content survives in the -wal file. Checkpointing only before the VACUUM
 *      (the obvious order) leaves the data readable.
 *
 * Shop settings survive so the app is immediately usable again.
 */
export function clearLocalData(): void {
  const db = getDb();

  db.pragma('secure_delete = ON');

  const wipe = db.transaction(() => {
    db.prepare(`DELETE FROM invoice_items`).run();
    db.prepare(`DELETE FROM invoices`).run();
    db.prepare(`DELETE FROM customers`).run();
    db.prepare(`DELETE FROM sync_state`).run();
    db.prepare(`DELETE FROM cloud_backups`).run();
    db.prepare(`DELETE FROM sqlite_sequence WHERE name IN ('invoices','invoice_items','customers','cloud_backups')`).run();
  });

  wipe();

  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM');
  db.pragma('wal_checkpoint(TRUNCATE)');
}
