/**
 * Google Drive backup over the REST APIs (zero SDK).
 *
 * Stores the unencrypted SQLite `.db` file directly in a dedicated Google Drive
 * folder using OAuth 2.0 (Desktop PKCE) and Drive API v3 multipart upload.
 * Keeps the packaged app small, startup instant, and every network call
 * testable against a `fetch` stub.
 */

import crypto from 'node:crypto';
import type { GoogleDriveSettings } from '../../../shared/types';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
export const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
export const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
export const GOOGLE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

export const DEFAULT_DRIVE_FOLDER_NAME = 'Prem Jewellers Backups';
export const MAX_DRIVE_SNAPSHOTS = 5;
export const LATEST_DB_FILENAME = 'prem-jewellers-latest.db';
export const HEALTH_PROBE_FILENAME = 'prem-jewellers-health.json';

export function snapshotDbFileName(prefix = 'prem-jewellers-snapshot', date = new Date()): string {
  const stamp = date.toISOString().replace(/[:.]/g, '-');
  return `${prefix}-${stamp}.db`;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  size?: string;
  sha256Checksum?: string;
  modifiedTime?: string;
  trashed?: boolean;
  appProperties?: Record<string, string>;
}

export function checksum(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function checksumBytes(data: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function isCloudConfigured(settings: GoogleDriveSettings): boolean {
  return Boolean(
    settings.enabled &&
      settings.clientId.trim() &&
      settings.clientSecret.trim() &&
      settings.refreshToken.trim(),
  );
}

interface AccessTokenSession {
  accessToken: string;
  expiresAt: number;
}

let cachedSession: AccessTokenSession | null = null;
let cachedFor = '';

export function clearCloudSession(): void {
  cachedSession = null;
  cachedFor = '';
}

function base64Url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function buildGoogleAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set('client_id', params.clientId.trim());
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', GOOGLE_DRIVE_SCOPES);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  return url.toString();
}

export async function exchangeAuthCode(params: {
  clientId: string;
  clientSecret: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<{ accessToken: string; refreshToken: string; expiresIn: number }> {
  const form = new URLSearchParams({
    client_id: params.clientId.trim(),
    client_secret: params.clientSecret.trim(),
    code: params.code,
    code_verifier: params.codeVerifier,
    redirect_uri: params.redirectUri,
    grant_type: 'authorization_code',
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });

  const body = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !body.access_token) {
    const detail = body.error_description || body.error || response.statusText;
    throw new Error(`Google OAuth sign-in failed: ${detail}`);
  }
  if (!body.refresh_token) {
    throw new Error(
      'Google did not return a refresh token. Remove app access in your Google Account security settings and connect again.',
    );
  }

  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresIn: body.expires_in ?? 3600,
  };
}

export async function fetchGoogleUserEmail(accessToken: string): Promise<string> {
  const response = await fetch(GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) return '';
  const body = (await response.json()) as { email?: string };
  return body.email ?? '';
}

export async function refreshAccessToken(settings: GoogleDriveSettings): Promise<string> {
  const cacheKey = `${settings.clientId.trim()}:${settings.refreshToken}`;
  if (cachedSession && cachedFor === cacheKey && Date.now() < cachedSession.expiresAt) {
    return cachedSession.accessToken;
  }

  const form = new URLSearchParams({
    client_id: settings.clientId.trim(),
    client_secret: settings.clientSecret.trim(),
    refresh_token: settings.refreshToken.trim(),
    grant_type: 'refresh_token',
  });

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });

  const body = (await response.json()) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !body.access_token) {
    const code = body.error ?? '';
    const detail = body.error_description || code || response.statusText;
    if (code === 'invalid_grant') {
      throw new Error(
        'Google Drive authorization expired or was revoked. Reconnect Google Drive in Settings.',
      );
    }
    throw new Error(`Google Drive sign-in failed: ${detail}`);
  }

  const lifetimeSeconds = Number(body.expires_in ?? 3600);
  cachedSession = {
    accessToken: body.access_token,
    // Refresh a minute early so an upload never expires mid-transfer.
    expiresAt: Date.now() + (lifetimeSeconds - 60) * 1000,
  };
  cachedFor = cacheKey;
  return body.access_token;
}

async function driveFetch(
  settings: GoogleDriveSettings,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const token = await refreshAccessToken(settings);
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    const text = await response.text();
    let detail = text || response.statusText;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } };
      if (parsed.error?.message) detail = parsed.error.message;
    } catch {
      // Non-JSON error body: surface it as-is.
    }
    throw new Error(`Google Drive error (${response.status}): ${detail}`);
  }

  return response;
}

async function driveJson<T>(
  settings: GoogleDriveSettings,
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await driveFetch(settings, url, init);
  const text = await response.text();
  return (text ? JSON.parse(text) : {}) as T;
}

function escapeQueryLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Ensures the backup folder exists on Google Drive, returning its folder ID. */
export async function ensureBackupFolder(settings: GoogleDriveSettings): Promise<string> {
  const folderName = settings.folderName.trim() || DEFAULT_DRIVE_FOLDER_NAME;

  if (settings.folderId.trim()) {
    try {
      const meta = await driveJson<DriveFileMeta>(
        settings,
        `${DRIVE_FILES_URL}/${encodeURIComponent(settings.folderId.trim())}?fields=id,name,trashed`,
      );
      if (meta.id && !meta.trashed) return meta.id;
    } catch (error) {
      if (!(error instanceof Error && /\(404\)/.test(error.message))) throw error;
    }
  }

  const query = [
    `mimeType = 'application/vnd.google-apps.folder'`,
    `name = '${escapeQueryLiteral(folderName)}'`,
    `trashed = false`,
  ].join(' and ');

  const searchUrl = new URL(DRIVE_FILES_URL);
  searchUrl.searchParams.set('q', query);
  searchUrl.searchParams.set('fields', 'files(id,name,modifiedTime)');
  searchUrl.searchParams.set('orderBy', 'modifiedTime desc');
  searchUrl.searchParams.set('pageSize', '10');

  const found = await driveJson<{ files?: DriveFileMeta[] }>(settings, searchUrl.toString());
  const existing = found.files?.[0];
  if (existing?.id) return existing.id;

  const created = await driveJson<DriveFileMeta>(settings, `${DRIVE_FILES_URL}?fields=id,name`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });

  if (!created.id) {
    throw new Error('Google Drive did not return a folder ID when creating the backup folder.');
  }
  return created.id;
}

/** Finds a named file inside a Google Drive folder, or null if absent. */
export async function findFileInFolder(
  settings: GoogleDriveSettings,
  folderId: string,
  fileName: string,
): Promise<DriveFileMeta | null> {
  const query = [
    `'${escapeQueryLiteral(folderId)}' in parents`,
    `name = '${escapeQueryLiteral(fileName)}'`,
    `trashed = false`,
  ].join(' and ');

  const url = new URL(DRIVE_FILES_URL);
  url.searchParams.set('q', query);
  url.searchParams.set(
    'fields',
    'files(id,name,size,sha256Checksum,modifiedTime,appProperties)',
  );
  url.searchParams.set('orderBy', 'modifiedTime desc');
  url.searchParams.set('pageSize', '5');

  const res = await driveJson<{ files?: DriveFileMeta[] }>(settings, url.toString());
  return res.files?.[0] ?? null;
}

/** Lists all `.db` backup files inside the backup folder, newest first. */
export async function listBackupFiles(
  settings: GoogleDriveSettings,
  folderId: string,
): Promise<DriveFileMeta[]> {
  const files: DriveFileMeta[] = [];
  let pageToken = '';

  const query = [
    `'${escapeQueryLiteral(folderId)}' in parents`,
    `trashed = false`,
    `name contains '.db'`,
  ].join(' and ');

  do {
    const url = new URL(DRIVE_FILES_URL);
    url.searchParams.set('q', query);
    url.searchParams.set(
      'fields',
      'nextPageToken,files(id,name,size,sha256Checksum,modifiedTime,appProperties)',
    );
    url.searchParams.set('orderBy', 'modifiedTime desc');
    url.searchParams.set('pageSize', '100');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const page = await driveJson<{ files?: DriveFileMeta[]; nextPageToken?: string }>(
      settings,
      url.toString(),
    );
    files.push(...(page.files ?? []));
    pageToken = page.nextPageToken ?? '';
  } while (pageToken);

  files.sort((a, b) => {
    const timeCmp = (b.modifiedTime ?? '').localeCompare(a.modifiedTime ?? '');
    return timeCmp !== 0 ? timeCmp : b.name.localeCompare(a.name);
  });

  return files;
}

export async function deleteFile(settings: GoogleDriveSettings, fileId: string): Promise<void> {
  try {
    await driveFetch(settings, `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
    });
  } catch (error) {
    if (error instanceof Error && /\(404\)/.test(error.message)) return;
    throw error;
  }
}

/** Keeps the newest `keepCount` `.db` snapshots in `folderId` and deletes older ones. */
export async function pruneOldBackupSnapshots(
  settings: GoogleDriveSettings,
  folderId: string,
  keepCount = MAX_DRIVE_SNAPSHOTS,
): Promise<string[]> {
  if (keepCount <= 0) return [];
  const files = await listBackupFiles(settings, folderId);
  const toDelete = files.slice(keepCount);
  const deletedIds: string[] = [];

  for (const file of toDelete) {
    await deleteFile(settings, file.id);
    deletedIds.push(file.id);
  }

  return deletedIds;
}

function buildMultipartBody(
  metadata: Record<string, unknown>,
  content: Buffer,
  mimeType: string,
): { body: Buffer; contentType: string } {
  const boundary = `pj_drive_${crypto.randomUUID().replace(/-/g, '')}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([head, content, tail]),
    contentType: `multipart/related; boundary=${boundary}`,
  };
}

/** Uploads a new file or updates an existing file in Google Drive via multipart upload. */
export async function uploadFile(
  settings: GoogleDriveSettings,
  options: {
    folderId: string;
    fileName: string;
    content: Buffer;
    mimeType: string;
    existingFileId?: string;
    appProperties?: Record<string, string>;
  },
): Promise<DriveFileMeta> {
  const metadata: Record<string, unknown> = {
    name: options.fileName,
    mimeType: options.mimeType,
  };
  if (!options.existingFileId) {
    metadata.parents = [options.folderId];
  }
  if (options.appProperties) {
    metadata.appProperties = options.appProperties;
  }

  const { body, contentType } = buildMultipartBody(metadata, options.content, options.mimeType);
  const fields = 'id,name,size,sha256Checksum,modifiedTime,appProperties';
  const target = options.existingFileId
    ? `${DRIVE_UPLOAD_URL}/${encodeURIComponent(options.existingFileId)}?uploadType=multipart&fields=${fields}`
    : `${DRIVE_UPLOAD_URL}?uploadType=multipart&fields=${fields}`;

  return driveJson<DriveFileMeta>(settings, target, {
    method: options.existingFileId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': contentType },
    body: new Uint8Array(body),
  });
}

export async function downloadFile(
  settings: GoogleDriveSettings,
  fileId: string,
): Promise<Buffer> {
  const response = await driveFetch(
    settings,
    `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`,
    { method: 'GET' },
  );
  return Buffer.from(await response.arrayBuffer());
}

/** Uploads a `.db` snapshot to Google Drive and optionally prunes older snapshots. */
export async function uploadDatabaseBackup(
  settings: GoogleDriveSettings,
  fileBytes: Buffer,
  options: {
    fileName?: string;
    overwriteExisting?: boolean;
    retainSnapshots?: number;
    appProperties?: Record<string, string>;
  } = {},
): Promise<{ file: DriveFileMeta; folderId: string; checksum: string; prunedIds: string[] }> {
  const folderId = await ensureBackupFolder(settings);
  const fileName = options.fileName ?? snapshotDbFileName();
  const sha256 = checksumBytes(fileBytes);
  const existing =
    options.overwriteExisting === true ? await findFileInFolder(settings, folderId, fileName) : null;

  const file = await uploadFile(settings, {
    folderId,
    fileName,
    content: fileBytes,
    mimeType: 'application/x-sqlite3',
    existingFileId: existing?.id,
    appProperties: {
      app: 'prem-jewellers-billing',
      sha256,
      ...(options.appProperties ?? {}),
    },
  });

  const retain = options.retainSnapshots ?? MAX_DRIVE_SNAPSHOTS;
  const prunedIds =
    retain > 0 ? await pruneOldBackupSnapshots(settings, folderId, retain) : [];

  return { file, folderId, checksum: sha256, prunedIds };
}

/** Downloads the newest `.db` snapshot from Google Drive and verifies its checksum if present. */
export async function downloadLatestDatabaseBackup(
  settings: GoogleDriveSettings,
): Promise<{ file: DriveFileMeta; bytes: Buffer; checksum: string } | null> {
  const folderId = await ensureBackupFolder(settings);
  const all = await listBackupFiles(settings, folderId);
  const target = all[0] ?? null;
  if (!target) return null;

  const bytes = await downloadFile(settings, target.id);
  const actualSha = checksumBytes(bytes);
  const expectedSha = target.sha256Checksum || target.appProperties?.sha256 || '';
  if (expectedSha && actualSha !== expectedSha) {
    throw new Error(
      'Downloaded Google Drive database backup failed checksum verification.',
    );
  }

  return { file: target, bytes, checksum: actualSha };
}

/** Verifies Google Drive credentials and read/write access without touching real data. */
export async function testCloudConnection(settings: GoogleDriveSettings): Promise<void> {
  if (!isCloudConfigured(settings)) {
    throw new Error('Connect your Google Drive account and enable Cloud Backup first.');
  }

  const folderId = await ensureBackupFolder(settings);
  const probe = { checkedAt: new Date().toISOString() };
  const probeBytes = Buffer.from(JSON.stringify(probe), 'utf8');
  const existing = await findFileInFolder(settings, folderId, HEALTH_PROBE_FILENAME);

  const uploaded = await uploadFile(settings, {
    folderId,
    fileName: HEALTH_PROBE_FILENAME,
    content: probeBytes,
    mimeType: 'application/json',
    existingFileId: existing?.id,
  });

  const downloaded = await downloadFile(settings, uploaded.id);
  if (checksumBytes(downloaded) !== checksumBytes(probeBytes)) {
    throw new Error('Google Drive write succeeded but the read-back did not match.');
  }
}
