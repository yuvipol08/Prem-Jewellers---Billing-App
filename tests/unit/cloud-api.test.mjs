/**
 * Google Drive REST v3 & OAuth 2.0 contract tests.
 *
 * globalThis.fetch is replaced with a scripted stub, so token refresh, PKCE
 * URL construction, folder lookup/creation, multipart `.db` upload/update,
 * pagination, download and SHA-256 verification all execute against the exact
 * requests Google Drive expects — no live Google account needed.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, test } from 'node:test';

const cloud = await import('../../dist-electron/shared-cloud.mjs').catch(() => null);
const {
  buildGoogleAuthUrl,
  checksum,
  checksumBytes,
  clearCloudSession,
  createPkcePair,
  DEFAULT_DRIVE_FOLDER_NAME,
  deleteFile,
  downloadLatestDatabaseBackup,
  ensureBackupFolder,
  exchangeAuthCode,
  isCloudConfigured,
  listBackupFiles,
  MAX_DRIVE_SNAPSHOTS,
  pruneOldBackupSnapshots,
  refreshAccessToken,
  snapshotDbFileName,
  testCloudConnection,
  uploadDatabaseBackup,
} = cloud ?? (await import('../../dist-electron/electron/main/services/cloud.js'));

const settings = {
  enabled: true,
  autoSync: true,
  clientId: 'client-123.apps.googleusercontent.com',
  clientSecret: 'secret-xyz',
  refreshToken: 'refresh-tok-1',
  accountEmail: 'shop@example.com',
  folderName: 'Prem Jewellers Backups',
  folderId: '',
};

/** Parses a multipart/related request body into `{ metadata, content }`. */
function parseMultipart(body, contentType) {
  const match = /boundary=([^\s;]+)/.exec(contentType);
  assert.ok(match, `missing multipart boundary in ${contentType}`);
  const boundary = match[1];
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const marker = Buffer.from(`--${boundary}`);

  const parts = [];
  let pos = buf.indexOf(marker);
  while (pos !== -1) {
    const next = buf.indexOf(marker, pos + marker.length);
    if (next === -1) break;
    // Strip leading CRLF and trailing CRLF before next boundary.
    const chunk = buf.subarray(pos + marker.length + 2, next - 2);
    const headerEnd = chunk.indexOf('\r\n\r\n');
    const headers = chunk.subarray(0, headerEnd).toString('utf8');
    const payload = chunk.subarray(headerEnd + 4);
    parts.push({ headers, payload });
    pos = next;
  }
  assert.equal(parts.length, 2, 'multipart body must contain metadata and content parts');
  return {
    metadata: JSON.parse(parts[0].payload.toString('utf8')),
    content: Buffer.from(parts[1].payload),
  };
}

/** In-memory stub mimicking Google OAuth2 + Drive v3 REST APIs. */
function createDriveStub({
  failRefresh = false,
  expiresIn = 3600,
  corruptDownload = false,
  missingRefreshOnCode = false,
} = {}) {
  const files = new Map();
  const calls = [];
  let nextId = 1;
  const original = globalThis.fetch;

  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = init.headers ?? {};
    calls.push({ url: href, method, headers, body: init.body });

    if (href.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(String(init.body ?? ''));
      if (form.get('grant_type') === 'authorization_code') {
        if (missingRefreshOnCode) {
          return new Response(JSON.stringify({ access_token: 'acc-1', expires_in: expiresIn }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            access_token: 'acc-code',
            refresh_token: 'refresh-new',
            expires_in: expiresIn,
          }),
          { status: 200 },
        );
      }

      if (failRefresh) {
        return new Response(
          JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been revoked.' }),
          { status: 400 },
        );
      }
      return new Response(
        JSON.stringify({ access_token: 'acc-live', expires_in: expiresIn }),
        { status: 200 },
      );
    }

    if (href.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      const u = new URL(href);
      const pathParts = u.pathname.split('/').filter(Boolean);
      const existingId = method === 'PATCH' ? pathParts[pathParts.length - 1] : null;
      const { metadata, content } = parseMultipart(init.body, headers['Content-Type'] ?? '');

      const id = existingId || `file-${nextId++}`;
      const prev = existingId ? files.get(existingId) : null;
      const record = {
        id,
        name: metadata.name ?? prev?.name ?? 'unnamed',
        mimeType: metadata.mimeType ?? prev?.mimeType ?? 'application/octet-stream',
        parents: metadata.parents ?? prev?.parents ?? [],
        trashed: false,
        modifiedTime: new Date(Date.now() + nextId * 1000).toISOString(),
        size: String(content.length),
        sha256Checksum: checksumBytes(content),
        appProperties: metadata.appProperties ?? prev?.appProperties ?? {},
        bytes: content,
      };
      files.set(id, record);
      const { bytes: _b, ...metaOut } = record;
      return new Response(JSON.stringify(metaOut), { status: 200 });
    }

    if (href.startsWith('https://www.googleapis.com/drive/v3/files')) {
      const u = new URL(href);
      const pathParts = u.pathname.split('/').filter(Boolean);
      const fileId = pathParts.length > 3 ? decodeURIComponent(pathParts[3]) : null;

      if (fileId && method === 'DELETE') {
        if (!files.has(fileId)) {
          return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
        }
        files.delete(fileId);
        return new Response(null, { status: 204 });
      }

      if (fileId && u.searchParams.get('alt') === 'media') {
        const rec = files.get(fileId);
        if (!rec) return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
        const out = corruptDownload ? Buffer.concat([Buffer.from('X'), rec.bytes.subarray(1)]) : rec.bytes;
        return new Response(out, { status: 200 });
      }

      if (fileId) {
        const rec = files.get(fileId);
        if (!rec) return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
        const { bytes: _b, ...metaOut } = rec;
        return new Response(JSON.stringify(metaOut), { status: 200 });
      }

      if (method === 'POST') {
        const meta = JSON.parse(String(init.body));
        const id = `folder-${nextId++}`;
        const rec = {
          id,
          name: meta.name,
          mimeType: meta.mimeType,
          parents: meta.parents ?? [],
          trashed: false,
          modifiedTime: new Date().toISOString(),
          bytes: Buffer.alloc(0),
        };
        files.set(id, rec);
        return new Response(JSON.stringify({ id: rec.id, name: rec.name }), { status: 200 });
      }

      // List / search
      const q = u.searchParams.get('q') ?? '';
      let matched = [...files.values()].filter((f) => !f.trashed);

      const parentMatch = /'([^']+)' in parents/.exec(q);
      if (parentMatch) matched = matched.filter((f) => f.parents.includes(parentMatch[1]));

      const mimeMatch = /mimeType = '([^']+)'/.exec(q);
      if (mimeMatch) matched = matched.filter((f) => f.mimeType === mimeMatch[1]);

      const nameEq = /name = '([^']+)'/.exec(q);
      if (nameEq) matched = matched.filter((f) => f.name === nameEq[1].replace(/\\'/g, "'"));

      if (q.includes("name contains '.db'")) {
        matched = matched.filter((f) => f.name.includes('.db'));
      }

      matched.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));

      const pageSize = Number(u.searchParams.get('pageSize') ?? '100');
      const token = u.searchParams.get('pageToken');
      const start = token ? Number(token) : 0;
      const slice = matched.slice(start, start + pageSize).map(({ bytes: _b, ...m }) => m);
      const nextPageToken = start + pageSize < matched.length ? String(start + pageSize) : undefined;
      return new Response(JSON.stringify({ files: slice, nextPageToken }), { status: 200 });
    }

    throw new Error(`Unexpected fetch URL: ${href}`);
  };

  return {
    files,
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

let active = null;
afterEach(() => {
  active?.restore();
  active = null;
  clearCloudSession();
});

// ------------------------------------------------------------------ helpers

test('configuration is complete only when Drive is enabled and OAuth credentials exist', () => {
  assert.equal(isCloudConfigured(settings), true);
  assert.equal(isCloudConfigured({ ...settings, enabled: false }), false);
  assert.equal(isCloudConfigured({ ...settings, clientId: '  ' }), false);
  assert.equal(isCloudConfigured({ ...settings, clientSecret: '' }), false);
  assert.equal(isCloudConfigured({ ...settings, refreshToken: '' }), false);
});

test('checksums are stable for objects and raw bytes', () => {
  assert.equal(checksum({ a: 1 }), checksum({ a: 1 }));
  assert.notEqual(checksum({ a: 1 }), checksum({ a: 2 }));
  assert.equal(
    checksumBytes(Buffer.from('SQLite format 3\0')),
    crypto.createHash('sha256').update(Buffer.from('SQLite format 3\0')).digest('hex'),
  );
});

// ------------------------------------------------------------------ OAuth 2.0

test('PKCE and Google auth URL include S256 challenge and drive.file scope', () => {
  const pkce = createPkcePair();
  assert.ok(pkce.verifier.length >= 43);
  assert.ok(pkce.challenge.length >= 43);

  const url = new URL(
    buildGoogleAuthUrl({
      clientId: settings.clientId,
      redirectUri: 'http://127.0.0.1:51234/callback',
      state: 'nonce-123',
      codeChallenge: pkce.challenge,
    }),
  );
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.ok(url.searchParams.get('scope').includes('drive.file'));
  assert.equal(url.searchParams.get('state'), 'nonce-123');
});

test('exchangeAuthCode returns refresh token and rejects when missing', async () => {
  active = createDriveStub();
  const ok = await exchangeAuthCode({
    clientId: settings.clientId,
    clientSecret: settings.clientSecret,
    code: 'auth-code',
    codeVerifier: 'verifier',
    redirectUri: 'http://127.0.0.1:1234/callback',
  });
  assert.equal(ok.refreshToken, 'refresh-new');

  active.restore();
  active = createDriveStub({ missingRefreshOnCode: true });
  await assert.rejects(
    () =>
      exchangeAuthCode({
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        code: 'auth-code',
        codeVerifier: 'verifier',
        redirectUri: 'http://127.0.0.1:1234/callback',
      }),
    /did not return a refresh token/i,
  );
});

test('access token is cached and refreshed early when near expiry', async () => {
  active = createDriveStub({ expiresIn: 3600 });
  await refreshAccessToken(settings);
  await refreshAccessToken(settings);
  assert.equal(
    active.calls.filter((c) => c.url.includes('oauth2.googleapis.com/token')).length,
    1,
    'access token should be cached',
  );

  clearCloudSession();
  active.restore();
  active = createDriveStub({ expiresIn: 30 }); // inside 60s safety window
  await refreshAccessToken(settings);
  await refreshAccessToken(settings);
  assert.equal(
    active.calls.filter((c) => c.url.includes('oauth2.googleapis.com/token')).length,
    2,
    'token inside 60s safety window should refresh',
  );
});

test('revoked Google token surfaces an actionable reconnect message', async () => {
  active = createDriveStub({ failRefresh: true });
  await assert.rejects(() => refreshAccessToken(settings), /Reconnect Google Drive/i);
});

// ------------------------------------------------------------------ Drive files

test('ensureBackupFolder creates the folder once and reuses it afterwards', async () => {
  active = createDriveStub();
  const id1 = await ensureBackupFolder(settings);
  const id2 = await ensureBackupFolder({ ...settings, folderId: id1 });
  const id3 = await ensureBackupFolder(settings);
  assert.equal(id1, id2);
  assert.equal(id1, id3);
  const created = [...active.files.values()].filter((f) => f.name === DEFAULT_DRIVE_FOLDER_NAME);
  assert.equal(created.length, 1);
});

test('uploading snapshots retains only the last 5 and deletes older ones', async () => {
  active = createDriveStub();
  const folderId = await ensureBackupFolder(settings);
  const uploadedIds = [];
  let lastBytes = null;

  for (let i = 1; i <= 7; i += 1) {
    const bytes = Buffer.from(`SQLite format 3\0snapshot-${i}`);
    lastBytes = bytes;
    const res = await uploadDatabaseBackup(
      { ...settings, folderId },
      bytes,
      { fileName: snapshotDbFileName('prem-jewellers-snapshot', new Date(Date.UTC(2026, 11, 9, i, 0, 0))) },
    );
    uploadedIds.push(res.file.id);
  }

  const remaining = await listBackupFiles({ ...settings, folderId }, folderId);
  assert.equal(remaining.length, MAX_DRIVE_SNAPSHOTS);
  assert.deepEqual(
    remaining.map((f) => f.id),
    uploadedIds.slice(2).reverse(),
    'newest 5 snapshots are retained and oldest 2 deleted',
  );

  const downloaded = await downloadLatestDatabaseBackup({ ...settings, folderId });
  assert.ok(downloaded);
  assert.deepEqual(downloaded.bytes, lastBytes);
  assert.equal(downloaded.checksum, checksumBytes(lastBytes));
});

test('deleteFile treats missing Drive files (404) as already deleted', async () => {
  active = createDriveStub();
  await deleteFile(settings, 'non-existent-id');
});

test('pruneOldBackupSnapshots keeps the configured count when manually invoked', async () => {
  active = createDriveStub();
  const folderId = await ensureBackupFolder(settings);
  for (let i = 0; i < 4; i += 1) {
    await uploadDatabaseBackup(
      { ...settings, folderId },
      Buffer.from(`SQLite format 3\0manual-${i}`),
      { fileName: `snap-${i}.db`, retainSnapshots: 0 },
    );
  }
  const deleted = await pruneOldBackupSnapshots(settings, folderId, 2);
  assert.equal(deleted.length, 2);
  assert.equal((await listBackupFiles(settings, folderId)).length, 2);
});

test('downloadLatestDatabaseBackup refuses corrupted bytes', async () => {
  active = createDriveStub();
  const res = await uploadDatabaseBackup(settings, Buffer.from('SQLite format 3\0intact'));
  active.restore();

  // Swap in a stub holding the same file but returning corrupted media bytes.
  const savedFiles = new Map(active.files);
  active = createDriveStub({ corruptDownload: true });
  for (const [k, v] of savedFiles) active.files.set(k, v);

  await assert.rejects(
    () => downloadLatestDatabaseBackup({ ...settings, folderId: res.folderId }),
    /checksum verification/i,
  );
});

test('listBackupFiles follows pageToken across pages', async () => {
  active = createDriveStub();
  const folderId = await ensureBackupFolder(settings);
  for (let i = 0; i < 120; i += 1) {
    await uploadDatabaseBackup(
      { ...settings, folderId },
      Buffer.from(`SQLite format 3\0${i}`),
      { fileName: `backup-${i}.db`, overwriteExisting: false, retainSnapshots: 0 },
    );
  }
  const listed = await listBackupFiles(settings, folderId);
  assert.equal(listed.length, 120);
});

test('testCloudConnection writes probe, downloads it back, and verifies checksum', async () => {
  active = createDriveStub();
  await testCloudConnection(settings);
  const probe = [...active.files.values()].find((f) => f.name.includes('health'));
  assert.ok(probe, 'health probe file was created on Drive');
});

test('testCloudConnection refuses to run before Google Drive is configured', async () => {
  await assert.rejects(
    () => testCloudConnection({ ...settings, refreshToken: '' }),
    /Connect your Google Drive account/i,
  );
});
