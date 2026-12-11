import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrowserWindow, dialog } from 'electron';
import type { BackupManifest, CloudStatus } from '../../../shared/types';
import {
  clearLocalData,
  countInvoicesChangedSince,
  createSnapshot,
  exportCleanDatabaseFile,
  restoreDatabaseFile,
  restoreSnapshot,
  validateDatabaseFile,
  type RestoreCounts,
  type Snapshot,
} from '../db/snapshot';
import {
  clearDirtyChanges,
  getDirtyChangeCount,
  getOwnerPinHash,
  getSettings,
  getSyncValue,
  recordCloudBackup,
  saveSettings,
  setOwnerPinHash,
  setSyncValue,
} from '../db/settings';
import {
  checksum,
  checksumBytes,
  clearCloudSession,
  DEFAULT_DRIVE_FOLDER_NAME,
  downloadFile,
  downloadLatestDatabaseBackup,
  ensureBackupFolder,
  isCloudConfigured,
  MAX_DRIVE_SNAPSHOTS,
  pruneOldBackupSnapshots,
  snapshotDbFileName,
  uploadDatabaseBackup,
} from './cloud';
import { configureOwnerPinStore, verifyOwnerPin } from './ownerAuth';

configureOwnerPinStore({
  readHash: getOwnerPinHash,
  writeHash: setOwnerPinHash,
});

const LAST_CLOUD_BACKUP = 'last_cloud_backup_at';
const LAST_CLOUD_SYNC = 'last_cloud_sync_at';
export const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2 hours
const STARTUP_CATCHUP_DELAY_MS = 5_000;

type StatusListener = (status: CloudStatus) => void;

let syncing = false;
let lastError: string | null = null;
let onlineHint = true;
let activeUpload: Promise<RestoreCounts> | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let autoSyncStarted = false;
let firstSyncAnchorMs: number | null = null;
const statusListeners = new Set<StatusListener>();

export function onCloudStatusChange(listener: StatusListener): () => void {
  statusListeners.add(listener);
  return () => statusListeners.delete(listener);
}

function emitCloudStatus(): void {
  if (statusListeners.size === 0) return;
  try {
    const status = cloudStatus();
    for (const listener of statusListeners) {
      listener(status);
    }
  } catch {
    // Database may already be closed during shutdown.
  }
}

function manifestFor(snapshot: Snapshot): BackupManifest {
  return {
    version: snapshot.version,
    createdAt: snapshot.createdAt,
    shopName: snapshot.shopName,
    invoiceCount: snapshot.invoices.length,
    customerCount: snapshot.customers.length,
    checksum: checksum({ customers: snapshot.customers, invoices: snapshot.invoices }),
  };
}

function backupFileName(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `prem-jewellers-backup-${stamp}.json`;
}

function makeTempDbPath(prefix: string): string {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return path.join(os.tmpdir(), `${prefix}-${unique}.db`);
}

function cleanupTempFile(filePath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${filePath}${suffix}`;
    try {
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

// ---------------------------------------------------------------- local files

export async function exportLocalBackup(
  parent: BrowserWindow | null,
): Promise<{ filePath: string; manifest: BackupManifest } | null> {
  const snapshot = createSnapshot();
  const manifest = manifestFor(snapshot);
  const { shop } = getSettings();

  const defaultPath = path.join(shop.localBackupFolder || os.homedir(), backupFileName());
  const options = {
    title: 'Save Offline Backup',
    defaultPath,
    filters: [{ name: 'Prem Jewellers Backup', extensions: ['json'] }],
  };

  const result = parent
    ? await dialog.showSaveDialog(parent, options)
    : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return null;

  fs.writeFileSync(result.filePath, JSON.stringify({ manifest, snapshot }, null, 2), 'utf8');
  return { filePath: result.filePath, manifest };
}

export async function importLocalBackup(
  parent: BrowserWindow | null,
): Promise<RestoreCounts | null> {
  const options = {
    title: 'Restore From Backup File',
    properties: ['openFile' as const],
    filters: [{ name: 'Prem Jewellers Backup', extensions: ['json'] }],
  };

  const result = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) return null;

  const raw = fs.readFileSync(result.filePaths[0], 'utf8');
  const parsed = JSON.parse(raw) as { manifest?: BackupManifest; snapshot?: Snapshot };
  const snapshot = parsed.snapshot ?? (parsed as unknown as Snapshot);

  // A mismatched checksum means the file was edited or truncated — refuse it
  // rather than importing a half-readable set of bills.
  if (parsed.manifest?.checksum) {
    const actual = checksum({ customers: snapshot.customers, invoices: snapshot.invoices });
    if (actual !== parsed.manifest.checksum) {
      throw new Error('This backup file is damaged — its contents do not match its checksum.');
    }
  }

  return restoreSnapshot(snapshot);
}

export async function chooseBackupFolder(parent: BrowserWindow | null): Promise<string | null> {
  const options = {
    title: 'Choose Backup Folder',
    properties: ['openDirectory' as const, 'createDirectory' as const],
  };
  const result = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
}

// --------------------------------------------------------------------- cloud

export function cloudStatus(): CloudStatus {
  const { googleDrive } = getSettings();
  const lastBackupAt = getSyncValue(LAST_CLOUD_BACKUP);

  return {
    configured: isCloudConfigured(googleDrive),
    autoSync: googleDrive.autoSync,
    syncing,
    accountEmail: googleDrive.accountEmail,
    lastBackupAt,
    lastSyncAt: getSyncValue(LAST_CLOUD_SYNC),
    lastError,
    // A COUNT, not a snapshot: this runs every time the Settings screen opens,
    // and loading every invoice with its line items made that O(n) in disk reads.
    // Everything counts as pending until a backup has run at least once.
    pendingChanges: Math.max(countInvoicesChangedSince(lastBackupAt), getDirtyChangeCount()),
  };
}

function persistResolvedFolderId(folderId: string): void {
  const current = getSettings();
  if (current.googleDrive.folderId !== folderId) {
    saveSettings({
      ...current,
      googleDrive: { ...current.googleDrive, folderId },
    });
  }
}

async function performDatabaseUpload(kind: 'manual' | 'auto'): Promise<RestoreCounts> {
  const { googleDrive } = getSettings();
  if (!isCloudConfigured(googleDrive)) {
    throw new Error('Connect Google Drive and enable Cloud Backup in Settings first.');
  }

  const dirtyBefore = getDirtyChangeCount();
  const tempDb = makeTempDbPath('pj-cloud-upload');
  try {
    const exported = await exportCleanDatabaseFile(tempDb);
    const bytes = fs.readFileSync(tempDb);
    const uploaded = await uploadDatabaseBackup(googleDrive, bytes, {
      fileName: snapshotDbFileName(),
      overwriteExisting: false,
      retainSnapshots: MAX_DRIVE_SNAPSHOTS,
      appProperties: {
        kind,
        invoiceCount: String(exported.invoiceCount),
        customerCount: String(exported.customerCount),
        createdAt: new Date().toISOString(),
      },
    });

    persistResolvedFolderId(uploaded.folderId);

    const now = new Date().toISOString();
    setSyncValue(LAST_CLOUD_BACKUP, now);
    setSyncValue(LAST_CLOUD_SYNC, now);
    clearDirtyChanges(dirtyBefore);
    recordCloudBackup({
      kind,
      driveFileId: uploaded.file.id,
      fileName: uploaded.file.name,
      checksum: uploaded.checksum,
      sizeBytes: exported.sizeBytes,
      invoiceCount: exported.invoiceCount,
      customerCount: exported.customerCount,
      verified: true,
    });
    lastError = null;

    return { invoices: exported.invoiceCount, customers: exported.customerCount };
  } finally {
    cleanupTempFile(tempDb);
  }
}

/** Uploads the clean SQLite `.db` snapshot to Google Drive, guarded against overlapping runs. */
export async function cloudBackup(kind: 'manual' | 'auto' = 'manual'): Promise<RestoreCounts> {
  if (activeUpload) return activeUpload;

  syncing = true;
  emitCloudStatus();

  const run = performDatabaseUpload(kind)
    .catch((error) => {
      lastError = error instanceof Error ? error.message : String(error);
      throw error;
    })
    .finally(() => {
      syncing = false;
      activeUpload = null;
      emitCloudStatus();
      if (autoSyncStarted) scheduleNextAutoSync();
    });

  activeUpload = run;
  return run;
}

/** Downloads the latest `.db` file from Google Drive, validates it, and swaps it in. */
export async function cloudRestore(): Promise<RestoreCounts> {
  const { googleDrive } = getSettings();
  if (!isCloudConfigured(googleDrive)) {
    throw new Error('Connect Google Drive and enable Cloud Backup in Settings first.');
  }

  syncing = true;
  emitCloudStatus();

  const tempDb = makeTempDbPath('pj-cloud-restore');
  try {
    const downloaded = await downloadLatestDatabaseBackup(googleDrive);
    if (!downloaded) {
      throw new Error('No database backup file was found in your Google Drive folder.');
    }

    fs.writeFileSync(tempDb, downloaded.bytes);
    const counts = restoreDatabaseFile(tempDb);

    const now = new Date().toISOString();
    setSyncValue(LAST_CLOUD_BACKUP, now);
    setSyncValue(LAST_CLOUD_SYNC, now);
    clearDirtyChanges();
    recordCloudBackup({
      kind: 'restore',
      driveFileId: downloaded.file.id,
      fileName: downloaded.file.name,
      checksum: downloaded.checksum,
      sizeBytes: downloaded.bytes.length,
      invoiceCount: counts.invoices,
      customerCount: counts.customers,
      verified: true,
    });
    lastError = null;
    return counts;
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    cleanupTempFile(tempDb);
    syncing = false;
    emitCloudStatus();
  }
}

/** Saves connected Google OAuth credentials and verifies/creates the Drive backup folder. */
export async function saveDriveConnection(params: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accountEmail: string;
  folderName?: string;
}): Promise<{ accountEmail: string; folderId: string; folderName: string }> {
  const current = getSettings();
  const folderName = params.folderName?.trim() || current.googleDrive.folderName || DEFAULT_DRIVE_FOLDER_NAME;

  const nextSettings = {
    ...current,
    googleDrive: {
      ...current.googleDrive,
      enabled: true,
      clientId: params.clientId.trim(),
      clientSecret: params.clientSecret.trim(),
      refreshToken: params.refreshToken.trim(),
      accountEmail: params.accountEmail.trim(),
      folderName,
      folderId: '',
    },
  };

  clearCloudSession();
  const folderId = await ensureBackupFolder(nextSettings.googleDrive);

  saveSettings({
    ...nextSettings,
    googleDrive: {
      ...nextSettings.googleDrive,
      folderId,
    },
  });

  lastError = null;
  emitCloudStatus();
  if (autoSyncStarted) scheduleNextAutoSync();
  return { accountEmail: nextSettings.googleDrive.accountEmail, folderId, folderName };
}

export function disconnectDriveAccount(): void {
  const current = getSettings();
  clearCloudSession();
  saveSettings({
    ...current,
    googleDrive: {
      ...current.googleDrive,
      enabled: false,
      refreshToken: '',
      accountEmail: '',
      folderId: '',
    },
  });
  lastError = null;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  emitCloudStatus();
}

// --------------------------------------------------------- automatic sync

function anchorTimestampMs(nowMs = Date.now()): number {
  const lastBackupAt = getSyncValue(LAST_CLOUD_BACKUP);
  if (lastBackupAt) {
    const parsed = Date.parse(lastBackupAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (firstSyncAnchorMs === null) {
    firstSyncAnchorMs = nowMs;
  }
  return firstSyncAnchorMs;
}

export function isAutoSyncDue(nowMs = Date.now()): boolean {
  const elapsed = nowMs - anchorTimestampMs(nowMs);
  return elapsed >= AUTO_SYNC_INTERVAL_MS;
}

function msUntilNextAutoSync(nowMs = Date.now()): number {
  const elapsed = nowMs - anchorTimestampMs(nowMs);
  if (elapsed >= AUTO_SYNC_INTERVAL_MS) return STARTUP_CATCHUP_DELAY_MS;
  return AUTO_SYNC_INTERVAL_MS - elapsed;
}

/**
 * Triggers one background upload if Google Drive auto-sync is enabled, online,
 * at least 2 hours have elapsed since the last backup (or sync anchor), and
 * there are unsynced changes. Never throws — errors are recorded on status.
 */
export async function runAutoSyncNow(nowMs = Date.now()): Promise<boolean> {
  const { googleDrive } = getSettings();
  if (!onlineHint || !googleDrive.autoSync || !isCloudConfigured(googleDrive)) {
    return false;
  }
  if (activeUpload) return false;
  if (!isAutoSyncDue(nowMs)) return false;

  const lastBackupAt = getSyncValue(LAST_CLOUD_BACKUP);
  if (Math.max(countInvoicesChangedSince(lastBackupAt), getDirtyChangeCount()) === 0) {
    // Advance anchor so an idle period resets the next 2-hour check cleanly.
    firstSyncAnchorMs = nowMs;
    return false;
  }

  try {
    await cloudBackup('auto');
    return true;
  } catch {
    // Error is already captured in `lastError` and emitted via `emitCloudStatus`.
    return false;
  }
}

export function scheduleNextAutoSync(delayMs?: number): void {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const { googleDrive } = getSettings();
  if (!googleDrive.autoSync || !isCloudConfigured(googleDrive)) return;

  const waitMs = delayMs ?? msUntilNextAutoSync();
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void runAutoSyncNow().finally(() => {
      if (autoSyncStarted) scheduleNextAutoSync();
    });
  }, waitMs);
  syncTimer.unref?.();
}

export function notifyLocalDataChanged(): void {
  emitCloudStatus();
}

export function notifyOnlineStatus(online: boolean): void {
  onlineHint = online;
  emitCloudStatus();
  if (!online) return;

  const lastBackupAt = getSyncValue(LAST_CLOUD_BACKUP);
  const pending = Math.max(countInvoicesChangedSince(lastBackupAt), getDirtyChangeCount());
  if (pending > 0 && isAutoSyncDue()) {
    scheduleNextAutoSync(1_000);
  } else if (autoSyncStarted && !syncTimer) {
    scheduleNextAutoSync();
  }
}

export function startAutoSync(): void {
  autoSyncStarted = true;
  if (firstSyncAnchorMs === null) {
    firstSyncAnchorMs = Date.now();
  }
  scheduleNextAutoSync();
}

export function stopAutoSync(): void {
  autoSyncStarted = false;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
}

// --------------------------------------------------------- emergency wipe

export interface EmergencyReport {
  uploadedInvoices: number;
  uploadedCustomers: number;
  verified: boolean;
  archiveId: string;
  clearedLocalData: boolean;
}

/**
 * Emergency Backup & Clear Device.
 *
 * Order matters and is deliberate: export a clean `.db` file, upload it to
 * Google Drive, download it back to verify both its SHA-256 checksum and SQLite
 * integrity, and only then erase the device. If any step fails, nothing is
 * deleted so a failed upload can never cost the shop its records.
 */
export async function emergencyBackupAndClear(ownerPin: string): Promise<EmergencyReport> {
  if (!ownerPin || !ownerPin.trim()) {
    throw new Error('Enter your Owner PIN to confirm.');
  }
  verifyOwnerPin(ownerPin);

  const { googleDrive } = getSettings();
  if (!isCloudConfigured(googleDrive)) {
    throw new Error(
      'Cloud backup is not configured. Records can only be cleared once they are safely uploaded.',
    );
  }

  const snapshot = createSnapshot();
  if (snapshot.invoices.length === 0 && snapshot.customers.length === 0) {
    throw new Error('There is nothing stored on this device to back up.');
  }

  if (activeUpload) {
    await activeUpload.catch(() => undefined);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveFileName = `prem-jewellers-emergency-${stamp}.db`;
  const tempUploadDb = makeTempDbPath('pj-emergency-up');
  const tempVerifyDb = makeTempDbPath('pj-emergency-verify');

  syncing = true;
  emitCloudStatus();

  try {
    // 1. Create a standalone, credential-free `.db` copy and upload the emergency
    //    snapshot (retention pruning runs only after verification passes).
    const exported = await exportCleanDatabaseFile(tempUploadDb);
    const uploadBytes = fs.readFileSync(tempUploadDb);

    const emergencyUpload = await uploadDatabaseBackup(googleDrive, uploadBytes, {
      fileName: archiveFileName,
      overwriteExisting: false,
      retainSnapshots: 0,
      appProperties: {
        kind: 'emergency',
        invoiceCount: String(exported.invoiceCount),
        customerCount: String(exported.customerCount),
        createdAt: new Date().toISOString(),
      },
    });

    persistResolvedFolderId(emergencyUpload.folderId);

    // 2. Verify by downloading the uploaded `.db` file back, checking SHA-256,
    //    and validating SQLite integrity + row counts on the downloaded bytes.
    const readBack = await downloadFile(googleDrive, emergencyUpload.file.id);
    if (checksumBytes(readBack) !== exported.checksum) {
      throw new Error(
        'Upload could not be verified against the cloud copy. Nothing was deleted from this device.',
      );
    }

    fs.writeFileSync(tempVerifyDb, readBack);
    const verifiedCounts = validateDatabaseFile(tempVerifyDb);
    if (
      verifiedCounts.invoices !== exported.invoiceCount ||
      verifiedCounts.customers !== exported.customerCount
    ) {
      throw new Error(
        'Upload could not be verified against the cloud copy. Nothing was deleted from this device.',
      );
    }

    // Prune older snapshots beyond the latest 5 only after verification passes.
    await pruneOldBackupSnapshots(googleDrive, emergencyUpload.folderId, MAX_DRIVE_SNAPSHOTS);

    // 3. Only now is it safe to erase.
    clearLocalData();
    const now = new Date().toISOString();
    setSyncValue(LAST_CLOUD_BACKUP, now);
    setSyncValue(LAST_CLOUD_SYNC, now);
    lastError = null;

    return {
      uploadedInvoices: exported.invoiceCount,
      uploadedCustomers: exported.customerCount,
      verified: true,
      archiveId: emergencyUpload.file.id || archiveFileName,
      clearedLocalData: true,
    };
  } catch (error) {
    lastError = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    cleanupTempFile(tempUploadDb);
    cleanupTempFile(tempVerifyDb);
    syncing = false;
    emitCloudStatus();
  }
}

/** Silent backup into the configured folder, used on exit when enabled. */
export function autoBackupToFolder(): string | null {
  const { shop } = getSettings();
  if (!shop.autoBackupOnExit || !shop.localBackupFolder) return null;

  try {
    fs.mkdirSync(shop.localBackupFolder, { recursive: true });
    const snapshot = createSnapshot();
    const filePath = path.join(shop.localBackupFolder, backupFileName());
    fs.writeFileSync(
      filePath,
      JSON.stringify({ manifest: manifestFor(snapshot), snapshot }, null, 2),
      'utf8',
    );
    return filePath;
  } catch {
    // Quitting must never be blocked by a backup problem.
    return null;
  }
}
