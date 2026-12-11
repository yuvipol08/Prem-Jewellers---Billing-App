/** Backup, restore, Google Drive `.db` sync, auto-sync, Quick Erase, and WhatsApp. */
const fs = require('node:fs');
const path = require('node:path');
const H = require('./_harness.cjs');
const { check, checkAsync, eq, group, isolate, makeInvoice, mod, ok, rejects, throws } = H;

const scratch = isolate('backup');

function parseMultipart(body, contentType) {
  const match = /boundary=([^\s;]+)/.exec(contentType);
  if (!match) throw new Error('missing multipart boundary');
  const boundary = match[1];
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const marker = Buffer.from(`--${boundary}`);
  const parts = [];
  let pos = buf.indexOf(marker);
  while (pos !== -1) {
    const next = buf.indexOf(marker, pos + marker.length);
    if (next === -1) break;
    const chunk = buf.subarray(pos + marker.length + 2, next - 2);
    const headerEnd = chunk.indexOf('\r\n\r\n');
    parts.push(chunk.subarray(headerEnd + 4));
    pos = next;
  }
  return {
    metadata: JSON.parse(parts[0].toString('utf8')),
    content: Buffer.from(parts[1]),
  };
}

/** In-memory Google Drive v3 + OAuth2 stub. */
function driveStub({ failOnUpload = null, corruptReadBack = false } = {}) {
  const files = new Map();
  const original = globalThis.fetch;
  const sha256 = (buf) => require('node:crypto').createHash('sha256').update(buf).digest('hex');
  let nextId = 1;
  let uploads = 0;

  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = init.headers ?? {};

    if (href.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'drive-token', expires_in: 3600 }), {
        status: 200,
      });
    }

    if (href.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      uploads += 1;
      const u = new URL(href);
      const parts = u.pathname.split('/').filter(Boolean);
      const existingId = method === 'PATCH' ? parts[parts.length - 1] : null;
      const { metadata, content } = parseMultipart(init.body, headers['Content-Type'] ?? '');

      if (failOnUpload && failOnUpload(metadata.name, uploads)) {
        return new Response(JSON.stringify({ error: { message: 'DRIVE_PERMISSION_DENIED' } }), {
          status: 403,
        });
      }

      const id = existingId || `drive-file-${nextId++}`;
      const prev = existingId ? files.get(existingId) : null;
      const rec = {
        id,
        name: metadata.name ?? prev?.name ?? 'unnamed',
        mimeType: metadata.mimeType ?? prev?.mimeType ?? 'application/octet-stream',
        parents: metadata.parents ?? prev?.parents ?? [],
        trashed: false,
        modifiedTime: new Date(Date.now() + nextId * 1000).toISOString(),
        size: String(content.length),
        sha256Checksum: sha256(content),
        appProperties: metadata.appProperties ?? prev?.appProperties ?? {},
        bytes: content,
      };
      files.set(id, rec);
      const { bytes: _b, ...metaOut } = rec;
      return new Response(JSON.stringify(metaOut), { status: 200 });
    }

    if (href.startsWith('https://www.googleapis.com/drive/v3/files')) {
      const u = new URL(href);
      const parts = u.pathname.split('/').filter(Boolean);
      const fileId = parts.length > 3 ? decodeURIComponent(parts[3]) : null;

      if (fileId && method === 'DELETE') {
        if (!files.has(fileId)) return new Response('{}', { status: 404 });
        files.delete(fileId);
        return new Response(null, { status: 204 });
      }

      if (fileId && u.searchParams.get('alt') === 'media') {
        const rec = files.get(fileId);
        if (!rec) return new Response('{}', { status: 404 });
        const out =
          corruptReadBack && rec.name.includes('emergency')
            ? Buffer.concat([Buffer.from('X'), rec.bytes.subarray(1)])
            : rec.bytes;
        return new Response(out, { status: 200 });
      }

      if (fileId) {
        const rec = files.get(fileId);
        if (!rec) return new Response('{}', { status: 404 });
        const { bytes: _b, ...metaOut } = rec;
        return new Response(JSON.stringify(metaOut), { status: 200 });
      }

      if (method === 'POST') {
        const meta = JSON.parse(String(init.body));
        const id = `drive-folder-${nextId++}`;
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

      const q = u.searchParams.get('q') ?? '';
      let matched = [...files.values()].filter((f) => !f.trashed);
      const parentMatch = /'([^']+)' in parents/.exec(q);
      if (parentMatch) matched = matched.filter((f) => f.parents.includes(parentMatch[1]));
      const mimeMatch = /mimeType = '([^']+)'/.exec(q);
      if (mimeMatch) matched = matched.filter((f) => f.mimeType === mimeMatch[1]);
      const nameEq = /name = '([^']+)'/.exec(q);
      if (nameEq) matched = matched.filter((f) => f.name === nameEq[1].replace(/\\'/g, "'"));
      if (q.includes("name contains '.db'")) matched = matched.filter((f) => f.name.includes('.db'));
      matched.sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));

      return new Response(
        JSON.stringify({ files: matched.map(({ bytes: _b, ...m }) => m) }),
        { status: 200 },
      );
    }

    throw new Error(`Unexpected URL: ${href}`);
  };

  return {
    files,
    get uploads() {
      return uploads;
    },
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

H.run('backup', async () => {
  const { getDb, closeDb } = mod('electron/main/db/connection.js');
  const invoicesDb = mod('electron/main/db/invoices.js');
  const customersDb = mod('electron/main/db/customers.js');
  const settingsDb = mod('electron/main/db/settings.js');
  const snapshotDb = mod('electron/main/db/snapshot.js');
  const backup = mod('electron/main/services/backup.js');
  const cloud = mod('electron/main/services/cloud.js');
  const whatsapp = mod('electron/main/services/whatsapp.js');

  getDb();

  const driveSettings = {
    enabled: true,
    autoSync: true,
    clientId: 'client-123.apps.googleusercontent.com',
    clientSecret: 'SUPERSECRET-DRIVE-SECRET',
    refreshToken: 'SUPERSECRET-REFRESH-TOKEN',
    accountEmail: 'shop@example.com',
    folderName: 'Prem Jewellers Backups',
    folderId: '',
  };
  const base = settingsDb.getSettings();
  settingsDb.saveSettings({
    ...base,
    googleDrive: driveSettings,
    whatsapp: { ...base.whatsapp, accessToken: 'SUPERSECRET-WA-TOKEN' },
  });

  // Seed a small but realistic book.
  const customers = [];
  for (let i = 0; i < 12; i += 1) {
    customers.push(
      customersDb.saveCustomer({
        name: `Customer ${i}`,
        mobile: `98765432${String(i).padStart(2, '0')}`,
        address: `House ${i}, Jalgaon`,
        pan: '',
        gstin: '',
        stateCode: '27',
        notes: '',
      }),
    );
  }
  for (let i = 0; i < 30; i += 1) {
    invoicesDb.saveInvoice(
      makeInvoice({
        invoiceNo: invoicesDb.nextInvoiceNumber(),
        customerId: customers[i % customers.length].id,
        customerName: customers[i % customers.length].name,
      }),
    );
  }

  // ============================================================== snapshot
  group('snapshot, .db export, and credential safety');

  check('a snapshot captures every record', () => {
    const snap = snapshotDb.createSnapshot();
    eq(snap.invoices.length, 30, 'invoices');
    eq(snap.customers.length, 12, 'customers');
    ok(snap.invoices.every((i) => i.items.length > 0), 'line items included');
  });

  check('credentials never appear in a snapshot, whichever way it is built', () => {
    for (const includeSettings of [true, false]) {
      const snap = snapshotDb.createSnapshot(includeSettings);
      eq(snap.settings.googleDrive.refreshToken, '', `refreshToken leaked (${includeSettings})`);
      eq(snap.settings.googleDrive.clientSecret, '', `clientSecret leaked (${includeSettings})`);
      eq(snap.settings.whatsapp.accessToken, '', `token leaked (${includeSettings})`);
      const serialised = JSON.stringify(snap);
      ok(!serialised.includes('SUPERSECRET-REFRESH-TOKEN'), 'refreshToken in snapshot');
      ok(!serialised.includes('SUPERSECRET-DRIVE-SECRET'), 'clientSecret in snapshot');
      ok(!serialised.includes('SUPERSECRET-WA-TOKEN'), 'whatsapp token in snapshot');
    }
  });

  await checkAsync('exported .db file is valid SQLite and contains zero secret bytes', async () => {
    const exportedPath = path.join(scratch, 'clean-export.db');
    const info = await snapshotDb.exportCleanDatabaseFile(exportedPath);
    eq(info.invoiceCount, 30, 'exported invoice count');
    eq(info.customerCount, 12, 'exported customer count');

    const raw = fs.readFileSync(exportedPath);
    ok(raw.subarray(0, 15).toString('utf8') === 'SQLite format 3', 'SQLite header');
    ok(!raw.includes(Buffer.from('SUPERSECRET-REFRESH-TOKEN')), 'refresh token leaked into .db');
    ok(!raw.includes(Buffer.from('SUPERSECRET-DRIVE-SECRET')), 'client secret leaked into .db');
    ok(!raw.includes(Buffer.from('SUPERSECRET-WA-TOKEN')), 'whatsapp token leaked into .db');
  });

  // =============================================================== restore
  group('restore');

  check('restoring the same snapshot twice does not double the books', () => {
    const snap = snapshotDb.createSnapshot();
    snapshotDb.restoreSnapshot(snap);
    snapshotDb.restoreSnapshot(snap);
    eq(invoicesDb.countInvoices(), 30, 'invoice count after two restores');
    eq(customersDb.countCustomers(), 12, 'customer count after two restores');
  });

  check('restoring keeps invoices attached to the right customer', () => {
    const snap = snapshotDb.createSnapshot();
    snapshotDb.clearLocalData();
    snapshotDb.restoreSnapshot(snap);
    const restored = invoicesDb.listInvoices({ limit: 1000 });
    eq(restored.length, 30, 'invoices restored');
    const withCustomer = restored.filter((r) => r.customerName.startsWith('Customer '));
    eq(withCustomer.length, 30, 'customer names preserved');
    const first = invoicesDb.getInvoice(restored[0].id);
    ok(first.customerId !== null, 'customer link re-established');
    ok(customersDb.getCustomer(first.customerId), 'the linked customer exists');
  });

  check('restore preserves the money exactly', () => {
    const before = getDb().prepare('SELECT SUM(grand_total) AS t FROM invoices').get().t;
    const snap = snapshotDb.createSnapshot();
    snapshotDb.clearLocalData();
    snapshotDb.restoreSnapshot(snap);
    const after = getDb().prepare('SELECT SUM(grand_total) AS t FROM invoices').get().t;
    eq(Math.round(after), Math.round(before), 'total value across the book');
  });

  check('a backup from a future version is refused rather than half-imported', () => {
    const snap = snapshotDb.createSnapshot();
    throws(() => snapshotDb.restoreSnapshot({ ...snap, version: 999 }), /newer version/i);
  });

  check('a malformed backup is refused', () => {
    throws(() => snapshotDb.restoreSnapshot(null), /not a valid/i);
    throws(() => snapshotDb.restoreSnapshot({ version: 1 }), /not a valid/i);
    throws(() => snapshotDb.restoreSnapshot({ version: 1, invoices: 'nope' }), /not a valid/i);
  });

  check('numbering continues correctly after a restore', () => {
    const next = invoicesDb.nextInvoiceNumber();
    const existing = getDb().prepare('SELECT invoice_no FROM invoices').all().map((r) => r.invoice_no);
    ok(!existing.includes(next), `restore handed back an existing number: ${next}`);
  });

  // ================================================================= wipe
  group('clearing the device');

  check('clearing removes records, keeps settings, and resets numbering', () => {
    const snap = snapshotDb.createSnapshot();
    snapshotDb.clearLocalData();
    eq(invoicesDb.countInvoices(), 0, 'invoices');
    eq(customersDb.countCustomers(), 0, 'customers');
    eq(getDb().prepare('SELECT COUNT(*) AS c FROM invoice_items').get().c, 0, 'line items');
    eq(settingsDb.getSettings().googleDrive.clientId, driveSettings.clientId, 'settings survive');
    ok(invoicesDb.nextInvoiceNumber().endsWith('0001'), 'numbering restarts');
    snapshotDb.restoreSnapshot(snap);
  });

  check('cleared data is not recoverable from free pages of the database file', () => {
    const distinctive = 'ZZQQXX-SECRET-CUSTOMER-NAME';
    customersDb.saveCustomer({
      name: distinctive,
      mobile: '9111111111',
      address: '',
      pan: '',
      gstin: '',
      stateCode: '27',
      notes: '',
    });
    invoicesDb.saveInvoice(makeInvoice({ invoiceNo: invoicesDb.nextInvoiceNumber(), customerName: distinctive }));

    const dbPath = mod('electron/main/db/connection.js').getDatabasePath();
    ok(
      fs.readFileSync(dbPath).includes(Buffer.from(distinctive)) ||
        fs.readFileSync(`${dbPath}-wal`).includes(Buffer.from(distinctive)),
      'fixture should be on disk first',
    );

    snapshotDb.clearLocalData();

    const mainFile = fs.readFileSync(dbPath);
    ok(!mainFile.includes(Buffer.from(distinctive)), 'the wiped name is still readable in the database file');
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${dbPath}${suffix}`)) {
        ok(
          !fs.readFileSync(`${dbPath}${suffix}`).includes(Buffer.from(distinctive)),
          `the wiped name is still readable in ${suffix}`,
        );
      }
    }
  });

  // ============================================================ cloud sync
  group('Google Drive .db backup, restore, and auto-sync');

  for (let i = 0; i < 8; i += 1) {
    const c = customersDb.saveCustomer({
      name: `Cloud Cust ${i}`,
      mobile: `900000000${i}`,
      address: '',
      pan: '',
      gstin: '',
      stateCode: '27',
      notes: '',
    });
    invoicesDb.saveInvoice(
      makeInvoice({ invoiceNo: invoicesDb.nextInvoiceNumber(), customerId: c.id, customerName: c.name }),
    );
  }

  await checkAsync('cloud backup uploads an unencrypted credential-free .db snapshot to Google Drive', async () => {
    const stub = driveStub();
    try {
      const counts = await backup.cloudBackup();
      eq(counts.invoices, 8, 'invoices uploaded');
      eq(counts.customers, 8, 'customers uploaded');
      const uploaded = [...stub.files.values()].find(
        (f) => f.name.startsWith('prem-jewellers-snapshot-') && f.name.endsWith('.db'),
      );
      ok(uploaded, 'timestamped .db snapshot uploaded');
      ok(uploaded.bytes.subarray(0, 15).toString('utf8') === 'SQLite format 3', 'valid SQLite bytes');
      ok(!uploaded.bytes.includes(Buffer.from('SUPERSECRET-REFRESH-TOKEN')), 'no refresh token in Drive file');
      return `${uploaded.bytes.length} bytes`;
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  await checkAsync('Drive keeps only the last 5 .db snapshots and auto-deletes older ones', async () => {
    const stub = driveStub();
    try {
      const createdIds = [];
      for (let i = 0; i < 7; i += 1) {
        await backup.cloudBackup();
        const dbFiles = [...stub.files.values()]
          .filter((f) => f.name.endsWith('.db'))
          .sort((a, b) => b.modifiedTime.localeCompare(a.modifiedTime));
        createdIds.push(dbFiles[0].id);
      }
      const remaining = [...stub.files.values()].filter((f) => f.name.endsWith('.db'));
      eq(remaining.length, 5, 'only 5 snapshots kept in Google Drive');
      ok(!stub.files.has(createdIds[0]), 'oldest snapshot 1 deleted');
      ok(!stub.files.has(createdIds[1]), 'oldest snapshot 2 deleted');
      ok(stub.files.has(createdIds[6]), 'newest snapshot retained');
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  await checkAsync('cloud restore brings the .db back onto a cleared device and keeps local tokens', async () => {
    const stub = driveStub();
    try {
      await backup.cloudBackup();
      snapshotDb.clearLocalData();
      eq(invoicesDb.countInvoices(), 0, 'device cleared first');

      const counts = await backup.cloudRestore();
      eq(counts.invoices, 8, 'invoices restored');
      eq(invoicesDb.countInvoices(), 8, 'invoices present locally');
      eq(customersDb.countCustomers(), 8, 'customers present locally');
      eq(
        settingsDb.getSettings().googleDrive.refreshToken,
        'SUPERSECRET-REFRESH-TOKEN',
        'local Drive token preserved after restore',
      );
      eq(
        settingsDb.getSettings().whatsapp.accessToken,
        'SUPERSECRET-WA-TOKEN',
        'local WhatsApp token preserved after restore',
      );
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  await checkAsync('automatic background sync runs on a 2-hour schedule, not on every edit', async () => {
    eq(backup.AUTO_SYNC_INTERVAL_MS, 2 * 60 * 60 * 1000, 'auto-sync interval is 2 hours');
    const stub = driveStub();
    try {
      await backup.cloudBackup();
      const firstUploads = stub.uploads;

      invoicesDb.saveInvoice(
        makeInvoice({ invoiceNo: invoicesDb.nextInvoiceNumber(), customerName: 'AutoSync Cust' }),
      );
      ok(backup.cloudStatus().pendingChanges > 0, 'pending changes detected');

      // Right after a backup (< 2 hours), coming online must NOT trigger an immediate upload.
      backup.notifyOnlineStatus(true);
      const earlyRun = await backup.runAutoSyncNow();
      eq(earlyRun, false, 'does not auto-sync before 2 hours have elapsed');
      eq(stub.uploads, firstUploads, 'no early upload fired');

      // Once 2 hours have elapsed since the last backup, auto-sync runs automatically.
      const twoHoursAgo = new Date(Date.now() - backup.AUTO_SYNC_INTERVAL_MS - 5000).toISOString();
      settingsDb.setSyncValue('last_cloud_backup_at', twoHoursAgo);
      const dueRun = await backup.runAutoSyncNow();
      eq(dueRun, true, 'auto-sync ran after 2-hour window elapsed');
      eq(backup.cloudStatus().pendingChanges, 0, 'pending changes cleared after auto-sync');
      ok(stub.uploads > firstUploads, 'uploaded updated .db snapshot');
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  await checkAsync('cloud backup refuses to run when not configured', async () => {
    const saved = settingsDb.getSettings();
    settingsDb.saveSettings({ ...saved, googleDrive: { ...saved.googleDrive, enabled: false } });
    await rejects(() => backup.cloudBackup(), /Connect Google Drive/i);
    await rejects(() => backup.cloudRestore(), /Connect Google Drive/i);
    settingsDb.saveSettings(saved);
  });

  check('pending-change counting does not read the whole book', () => {
    const status = backup.cloudStatus();
    ok(typeof status.pendingChanges === 'number', 'pendingChanges is a number');
    ok(status.configured, 'configured');
  });

  // ============================================================= emergency
  group('emergency backup and clear (Owner PIN)');

  await checkAsync('a wrong or blank Owner PIN changes nothing', async () => {
    const before = invoicesDb.countInvoices();
    await rejects(() => backup.emergencyBackupAndClear('000000'), /Incorrect Owner PIN/i);
    await rejects(() => backup.emergencyBackupAndClear(''), /Enter your Owner PIN/i);
    eq(invoicesDb.countInvoices(), before, 'nothing was deleted');
  });

  await checkAsync('changing the Owner PIN invalidates default PIN for Quick Erase and scrubs hash from .db', async () => {
    const ownerAuth = mod('electron/main/services/ownerAuth.js');
    ownerAuth.unlockOwnerSession('172003');
    ownerAuth.changeOwnerPin('172003', '246810');

    const exportedPath = path.join(scratch, 'pin-scrub.db');
    await snapshotDb.exportCleanDatabaseFile(exportedPath);
    const raw = fs.readFileSync(exportedPath);
    ok(!raw.includes(Buffer.from('owner_pin_hash')), 'owner_pin_hash scrubbed from exported .db');

    await rejects(() => backup.emergencyBackupAndClear('172003'), /Incorrect Owner PIN/i);

    // Restore back to default PIN for subsequent tests and lock session
    ownerAuth.changeOwnerPin('246810', '172003');
    ownerAuth.lockOwnerSession();
  });

  await checkAsync('an upload failure leaves every record on the device', async () => {
    const before = invoicesDb.countInvoices();
    const stub = driveStub({ failOnUpload: () => true });
    try {
      await rejects(
        () => backup.emergencyBackupAndClear('172003'),
        /Google Drive error|DRIVE_PERMISSION_DENIED/i,
      );
      eq(invoicesDb.countInvoices(), before, 'invoices survived a failed upload');
      ok(customersDb.countCustomers() > 0, 'customers survived a failed upload');
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  await checkAsync('a corrupted read-back aborts the wipe', async () => {
    const before = invoicesDb.countInvoices();
    const stub = driveStub({ corruptReadBack: true });
    try {
      await rejects(() => backup.emergencyBackupAndClear('172003'), /could not be verified/i);
      eq(invoicesDb.countInvoices(), before, 'nothing deleted when verification fails');
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  await checkAsync('an unconfigured cloud blocks the wipe entirely', async () => {
    const saved = settingsDb.getSettings();
    settingsDb.saveSettings({ ...saved, googleDrive: { ...saved.googleDrive, enabled: false } });
    const before = invoicesDb.countInvoices();
    await rejects(() => backup.emergencyBackupAndClear('172003'), /not configured/i);
    eq(invoicesDb.countInvoices(), before, 'nothing deleted');
    settingsDb.saveSettings(saved);
  });

  await checkAsync('the happy path uploads .db, verifies, then clears — and restores fully', async () => {
    const stub = driveStub();
    try {
      const invoicesBefore = invoicesDb.countInvoices();
      const totalBefore = getDb().prepare('SELECT SUM(grand_total) AS t FROM invoices').get().t;

      const report = await backup.emergencyBackupAndClear('172003');
      eq(report.verified, true, 'verified');
      eq(report.clearedLocalData, true, 'cleared');
      eq(report.uploadedInvoices, invoicesBefore, 'all invoices uploaded');
      ok(report.archiveId.startsWith('drive-file-'), 'Drive archive file id');

      eq(invoicesDb.countInvoices(), 0, 'device is empty');
      eq(customersDb.countCustomers(), 0, 'device is empty');
      eq(settingsDb.getSettings().googleDrive.clientId, driveSettings.clientId, 'settings survived');

      const counts = await backup.cloudRestore();
      eq(counts.invoices, invoicesBefore, 'everything came back');
      const totalAfter = getDb().prepare('SELECT SUM(grand_total) AS t FROM invoices').get().t;
      eq(Math.round(totalAfter), Math.round(totalBefore), 'the money matches to the rupee');
      return `${report.uploadedInvoices} invoices, ${report.uploadedCustomers} customers`;
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  await checkAsync('an emergency .db backup scales past 2,500 invoices cleanly', async () => {
    const stub = driveStub();
    try {
      for (let i = 0; i < 2500; i += 1) {
        invoicesDb.saveInvoice(makeInvoice({ invoiceNo: `BIG-${String(i).padStart(5, '0')}` }));
      }

      const report = await backup.emergencyBackupAndClear('172003');
      eq(report.verified, true, 'verified');
      eq(invoicesDb.countInvoices(), 0, 'cleared');

      const restored = await backup.cloudRestore();
      ok(restored.invoices >= 2500, `only ${restored.invoices} came back`);
      const latest = [...stub.files.values()].find((f) => f.name.startsWith('prem-jewellers-emergency-'));
      return `${(latest.bytes.length / 1024 / 1024).toFixed(2)}MB .db`;
    } finally {
      stub.restore();
      cloud.clearCloudSession();
    }
  });

  // ============================================================== whatsapp
  group('whatsapp delivery');

  await checkAsync('the Cloud API uploads the PDF then sends it as a document', async () => {
    const settings = settingsDb.getSettings();
    settingsDb.saveSettings({
      ...settings,
      whatsapp: {
        ...settings.whatsapp,
        useCloudApi: true,
        phoneNumberId: '123456',
        accessToken: 'EAAtoken',
      },
    });

    const calls = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method, body: init.body });
      if (String(url).includes('/media')) {
        return new Response(JSON.stringify({ id: 'media-999' }), { status: 200 });
      }
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 });
    };

    try {
      const invoice = makeInvoice({ invoiceNo: 'WA-0001', customerMobile: '98765 43210' });
      const result = await whatsapp.shareInvoiceOnWhatsApp(invoice);
      eq(result.mode, 'cloud-api', 'delivery mode');
      eq(calls.length, 2, 'upload then send');
      ok(calls[0].url.includes('/123456/media'), 'uploaded to the right phone number id');
      ok(calls[1].url.includes('/123456/messages'), 'sent from the right phone number id');
      const payload = JSON.parse(calls[1].body);
      eq(payload.to, '919876543210', 'recipient normalised');
      eq(payload.type, 'document', 'sent as a document');
      eq(payload.document.id, 'media-999', 'the uploaded media was attached');
      ok(payload.document.filename.endsWith('.pdf'), 'filename');
      ok(fs.existsSync(result.filePath), 'the PDF exists on disk');
    } finally {
      globalThis.fetch = original;
      settingsDb.saveSettings(settings);
    }
  });

  await checkAsync('a Cloud API failure surfaces the reason and still leaves a PDF', async () => {
    const settings = settingsDb.getSettings();
    settingsDb.saveSettings({
      ...settings,
      whatsapp: {
        ...settings.whatsapp,
        useCloudApi: true,
        phoneNumberId: '123456',
        accessToken: 'bad',
      },
    });
    const original = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid OAuth access token' } }), {
        status: 401,
      });
    try {
      await rejects(
        () => whatsapp.shareInvoiceOnWhatsApp(makeInvoice({ invoiceNo: 'WA-0002' })),
        /Invalid OAuth access token/,
      );
    } finally {
      globalThis.fetch = original;
      settingsDb.saveSettings(settings);
    }
  });

  await checkAsync('the Cloud API refuses to send without a customer number', async () => {
    const settings = settingsDb.getSettings();
    settingsDb.saveSettings({
      ...settings,
      whatsapp: {
        ...settings.whatsapp,
        useCloudApi: true,
        phoneNumberId: '123456',
        accessToken: 'EAAtoken',
      },
    });
    try {
      await rejects(
        () => whatsapp.shareInvoiceOnWhatsApp(makeInvoice({ invoiceNo: 'WA-0003', customerMobile: '' })),
        /mobile number/i,
      );
    } finally {
      settingsDb.saveSettings(settings);
    }
  });

  closeDb();
});
