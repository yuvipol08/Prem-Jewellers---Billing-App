# Admin Guide

For whoever maintains the software — not for the counter staff.

Maintained by **TridentCrew** — 9096310817 · contact@tridentcrew.com

## Architecture in one page

```
shared/          pure domain code, imported by BOTH sides
  business.ts    LOCKED shop identity — edit here, never at runtime
  fonts.ts       generated: invoice faces inlined as base64
  types.ts       every record shape
  calc.ts        GST, making charges, round-off, amount in words
  numbering.ts   financial-year series, LIKE escaping, sequence parsing
  invoiceTemplate.ts   the A4 invoice as one HTML function
  whatsapp.ts    number normalisation and message templating
  api.ts         the IPC contract shared by preload and renderer

electron/main/   the only process with disk, network and print access
  db/            better-sqlite3: connection, migrations, repositories, snapshot
  services/      documents (PDF/print), whatsapp, cloud (Google Drive REST), googleAuth, ownerAuth, backup
  ipc.ts         every channel, each wrapped so failures return {ok,message}
  index.ts       lifecycle, window, single-instance lock, navigation guards

electron/preload/  the one bridge; nothing else crosses

src/             React renderer — no Node access at all
```

The important property: **`shared/calc.ts` and `shared/invoiceTemplate.ts` are imported by both
the renderer and the main process.** The number on screen and the number on paper cannot diverge,
because they are produced by the same function.

## Database

SQLite via `better-sqlite3`, WAL mode, `synchronous = NORMAL`, foreign keys on.

| Table | Holds |
| --- | --- |
| `customers` | the customer book |
| `invoices` | one row per bill, with computed totals **stored alongside the inputs** |
| `invoice_items` | line items, cascade-deleted with their invoice |
| `settings` | one JSON blob under key `app_settings` |
| `sync_state` | last cloud backup / sync timestamps |
| `cloud_backups` | local audit log of cloud uploads, emergency backups and restores |

Totals are stored, not recomputed on read. This is deliberate: changing the default GST rate or a
making-charge mode next year must never alter what an old bill says.

### Migrations

Forward-only, keyed off `PRAGMA user_version`, in `electron/main/db/connection.ts`. To add one,
append a function to the `migrations` array — never edit an existing entry. Each step runs inside
a transaction with the version bump, so an interrupted upgrade cannot half-apply.

### Invoice numbering

Derived from stored data, not a counter. `nextInvoiceNumber()` scans existing numbers in the
current series and takes the highest + 1. This means restoring a backup or clearing the device can
never reissue a number. The prefix is escaped before it reaches `LIKE`, so a prefix containing
`_` or `%` cannot scan the wrong series.

## Common tasks

### Change the invoice layout

Everything printed lives in `shared/invoiceTemplate.ts`. It is one function returning a complete
HTML document with inline CSS in millimetres. Preview, PDF and printer all use it, so a change
lands in all three.

Watch the page budget: at present up to **nine** item lines fit one A4 sheet. The default filler
row count (10) was chosen by measuring actual page counts; if you change row heights or paddings,
re-measure with `npm run test:core`, which asserts one page for a nine-line bill.

### Change GST behaviour

`shared/calc.ts`. Discount is apportioned pro-rata by line value so each HSN line keeps a correct
taxable value for the return. `tests/unit/gst-manual.test.mjs` contains nine hand-worked scenarios
with the arithmetic written out — update those first if the rules change.

### Change the shop's business details

Edit `shared/business.ts` and rebuild. Those values are copied into the default settings and
re-applied on every settings read, so a stale value in the database — from an older build or a
restored backup — can never reach a printed invoice. `LOCKED_SHOP_FIELDS` in
`shared/defaults.ts` lists which keys are enforced this way; Settings renders them read-only.

`missingBusinessDetails()` drives the warning banner. Add a field to `REQUIRED_FOR_COMPLIANCE`
if it must be present before invoices are considered compliant.

### Change the fonts

The invoice embeds its faces as base64 so the document is self-contained and prints identically
on every machine. After changing a font dependency, run `npm run fonts` to regenerate
`shared/fonts.ts`. The UI loads the same families from `@fontsource` through the bundler.

### Add a setting

1. Add the field to `ShopSettings` (or the relevant block) in `shared/types.ts`
2. Add a default in `shared/defaults.ts`
3. Add the control in `src/pages/SettingsPage.tsx`

`mergeSettings()` deep-merges stored settings over the defaults, so existing installs pick up new
keys automatically without a migration.

### Add an IPC channel

1. Add the channel name to `IPC` and the method to `BillingApi` in `shared/api.ts`
2. Register the handler in `electron/main/ipc.ts` (wrap in `guarded()` if it can fail)
3. Expose it in `electron/preload/index.ts`

The typed contract means missing any step is a compile error.

## Running the checks

```bash
npm run typecheck     # both TypeScript projects
npm test              # 94 unit tests
npm run test:core     # database, numbering, billing cycle, PDF
npm run test:backup   # backup, restore, cloud, emergency wipe, WhatsApp
npm run test:security # injection, escaping, credentials, isolation
npm run test:ui       # boots the built UI and drives it
npm run test:perf     # 5,000-invoice stress, memory, timings
npm run qa            # everything, writes qa-results/summary.json
```

On headless Linux the QA runner adds `xvfb-run` by itself. On Windows and macOS it runs Electron
directly. Raise the stress size with `PJ_STRESS_INVOICES=20000 npm run test:perf`.

## Building

```bash
npm run build         # compile only
npm run dist:win      # NSIS installer + portable exe
npm run dist:mac      # DMG (must run on a Mac)
npm run docs          # regenerate the User Manual PDF
```

No compiler toolchain is needed. `better-sqlite3` ships ABI-stable N-API prebuilds for every
platform, which is why `npmRebuild: false` is set in `electron-builder.yml` and there is no
`postinstall` script. If you ever see node-gyp or MSBuild errors, something has re-enabled a
rebuild that this project does not need.

## Cloud storage layout

Google Drive REST API v3 + OAuth 2.0 (PKCE Desktop loopback flow) — no Google SDK is bundled.
Instead of syncing records to an online database, the app stores the unencrypted, credential-scrubbed
SQLite `.db` file directly in a dedicated Google Drive folder (`Prem Jewellers Backups` by default):

```
Prem Jewellers Backups/
  prem-jewellers-snapshot-<timestamp>.db     manual / 2-hour auto-sync snapshots (last 5 kept)
  prem-jewellers-emergency-<timestamp>.db    snapshot created by Quick Erase (counts toward last 5)
  prem-jewellers-health.json                 written and read back by Test Connection
```

`exportCleanDatabaseFile()` uses SQLite's online `backup()` API, strips `googleDrive.refreshToken`,
`googleDrive.clientSecret`, and `whatsapp.accessToken`, and runs `VACUUM` with `secure_delete = ON`
so zero secret bytes remain in the uploaded `.db` file. SHA-256 checksums are stored in
`appProperties.sha256` and verified on download alongside `PRAGMA integrity_check`. Automatic sync
runs every 2 hours (`AUTO_SYNC_INTERVAL_MS`), and `pruneOldBackupSnapshots()` retains only the newest
5 `.db` files in the Drive folder.

## Printing

Printing does **not** use Electron's print dialog. `webContents.print({ silent: false })` opens
Chromium's print-preview UI, but Electron never wires up the `PrintPreviewUI` data source that
fills the preview pane, so it renders *"This app doesn't support print preview."* There is no
option that fixes this — the dialog itself is the problem.

The flow instead is:

1. `listPrinters()` wraps `getPrintersAsync()` for the picker in the preview toolbar, and returns
   which printer is preselected and why.

   Detecting the default needed more than the `options` bag. Electron dropped `isDefault` from
   `PrinterInfo`, and Windows does not reliably populate a replacement key — so detection returned
   nothing there and selection fell through to `printers[0]`, which on a stock Windows install is
   often OneNote. `readSystemDefaultPrinter()` now reads the authoritative value from
   `HKCU\Software\Microsoft\Windows NT\CurrentVersion\Windows` and parses the printer name out
   of it. Any failure falls back a step rather than throwing.

   `selectPrinter()` in `shared/printers.ts` holds the order: the shop's remembered printer if it
   is still connected, then the OS default, then **the first printer that puts ink on paper**, and
   only then whatever is left. That third step is what stops a virtual printer being guessed at.
   `isVirtualPrinter()` matches OneNote, Print to PDF, XPS, Fax and the common PDF writers.
2. `printInvoice(invoice, { deviceName })` prints silently to that printer, from the same HTML the
   preview and the PDF are built from, with `pageSize: 'A4'` and `marginType: 'none'`.
3. A named printer that is no longer connected is refused with a message, never silently
   substituted — printing a customer's bill on some other device is worse than not printing.
4. `useSystemDialog: true` still opens the OS dialog for tray and duplex options. That path shows
   the unsupported-preview message, which is why it is opt-in.

**Save PDF never touches a printer.** It goes through `printToPDF` and writes the file directly,
so it cannot open OneNote or any other application.

If you ever reinstate the system dialog as the default, expect the message to come back.

## Things that will bite you

- **Stale React closures.** Any async handler that reads `invoice` or `dirty` from render state
  after an `await` is reading pre-save values. `BillingPage` uses `persistedRef` for exactly this
  reason. This caused a duplicate-billing bug; do not undo it.
- **WAL and VACUUM ordering.** In `clearLocalData()` the checkpoint after the VACUUM is load
  bearing. Removing it leaves wiped records readable in the `-wal` file.
- **The preview frame needs `allow-same-origin`.** A bare `sandbox=""` gives the document an
  opaque origin, and Chromium then drops its inline `<style>` despite the CSP allowing
  `'unsafe-inline'` — the invoice renders unstyled and the preview looks blank. Scripts stay
  blocked; do not add `allow-scripts`.
- **Only the preview stage scrolls.** `.modal-body.flush` is `overflow: hidden` and the sheet is
  scaled to fit in both directions. Sizing the sheet at full height inside a scrolling modal body
  produced two nested scrollbars for the same content.
- **The render window is reused deliberately.** Creating a fresh `BrowserWindow` per PDF makes
  subsequent navigations fail on some platforms, and costs window construction per bill.
- **Snapshots must never carry credentials.** `createSnapshot()` strips them unconditionally.
  Do not add a caller-controlled bypass.

## Support checklist

When the shop reports a problem, collect: the app version (About dialog), what they were doing,
the exact message, and whether the header shows Online or Offline. Then take a backup file before
changing anything. `npm run doctor` reports environment problems in plain language.

---

## Support

Built and maintained by **TridentCrew**.

| | |
| --- | --- |
| Mobile | 9096310817 |
| Email | contact@tridentcrew.com |
