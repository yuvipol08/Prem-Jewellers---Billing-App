# Prem Jewellers Billing — Master Phase & Feature Checklist

Tracks implementation progress against the **TridentCrew Software Development Proposal (`TC-2026-PREM-BILL`)** and subsequent architecture updates (macOS target + Google Drive `.db` snapshot storage).

> **How this checklist is maintained:** Updated at the start and completion of every `/phase-driven-dev` phase alongside `CHANGELOG.md`.

---

## Phase Overview

| Phase | Title | Status | Commit / Notes |
| --- | --- | --- | --- |
| **Phase 00** | Core Offline-First Billing Prototype & Print Viewer | Done | `v1.0.0` .. `5b75def` |
| **Phase 01** | Google Drive `.db` Backup, OAuth 2.0 PKCE & Verified Quick Erase | Done | `fdf3168` |
| **Phase 02** | 5-Snapshot Drive Retention & 2-Hour Automatic Background Sync | Done | `fdf3168` |
| **Phase 02A** | Owner Mode, Stealth Lock, Offline PIN Reset & PIN Quick Erase | Done | Temp default PIN `172003` |
| **Phase 03** | Product Master & HSN Code Management | Pending | — |
| **Phase 04** | Reporting Centre (Daily, Monthly & GST Summary Reports) | Pending | — |
| **Phase 05** | Locked Business Identity, Invoice Parity & Docs Refresh | Pending | — |
| **Phase 06** | macOS Packaging, Live QA & Shop Deployment | Pending | — |

---

## Completed Phases

### Phase 00 — Core Offline-First Billing Prototype & Print Viewer (`5b75def`)
- [x] Offline-first SQLite database (`better-sqlite3`, WAL mode, transactional migrations)
- [x] Gold & Silver Billing screen (`BillingPage.tsx`) with keyboard-first navigation (`F1`, `F2`, `Alt+N`, `Ctrl+Enter`)
- [x] Calculation engine (`shared/calc.ts`): gross/net weight, flat/per-gram/percent making charges, pro-rata discount, CGST+SGST vs. IGST, round-off, amount in Indian words
- [x] Invoice numbering (`shared/numbering.ts`) with financial-year reset and custom start number
- [x] Customer Management (`CustomersPage.tsx`): add/edit/search, repeat auto-fill, purchase history
- [x] Invoice History (`InvoicesPage.tsx`): search, date/payment filters, today-only edit, cancel, duplicate, reprint
- [x] Payment Modes (`Cash`, `Cheque`, `Online` + reference)
- [x] A4 Invoice Template (`shared/invoiceTemplate.ts`), interactive print preview viewer, PDF export, OS printer selection
- [x] Dashboard (`DashboardPage.tsx`): today, month, FY sales tiles, 30-day bar chart, recent bills
- [x] Offline JSON backup/restore with SHA-256 verification and optional auto-backup on exit
- [x] WhatsApp invoice sharing (`electron/main/services/whatsapp.ts`)

### Phase 01 — Google Drive `.db` Storage & OAuth 2.0 (`fdf3168`)
- [x] Replaced Firebase Firestore with Google Drive REST API v3 (zero SDK, no online database)
- [x] OAuth 2.0 Desktop PKCE loopback sign-in (`electron/main/services/googleAuth.ts`, `drive.file` + `userinfo.email`)
- [x] Migration 2 (`cloud_backups` audit table) in `electron/main/db/connection.ts`
- [x] Standalone unencrypted `.db` export (`exportCleanDatabaseFile`) with `secure_delete = ON`, credential scrubbing, and `VACUUM`
- [x] Rollback-safe `.db` validation & restore (`validateDatabaseFile`, `restoreDatabaseFile`, `swapDatabaseFile`) preserving local machine OAuth/WhatsApp tokens
- [x] Verified Quick Erase (`emergencyBackupAndClear`): upload `.db` → read back → SHA-256 + `PRAGMA integrity_check` + count check → secure wipe
- [x] Fixed `countInvoicesChangedSince()` timestamp comparison (`julianday()`) + atomic dirty-mutation counter
- [x] Settings UI (`Cloud Backup`, `Emergency`) and live topbar sync indicator (`Online · Synced` / `Syncing…` / `N pending` / `Offline`)

### Phase 02 — 5-Snapshot Retention & 2-Hour Auto-Sync (`fdf3168`)
- [x] Timestamped `.db` snapshot uploads (`prem-jewellers-snapshot-<timestamp>.db` and `prem-jewellers-emergency-<timestamp>.db`)
- [x] Automatic Drive cleanup retaining only the **last 5** `.db` snapshots (`pruneOldBackupSnapshots`)
- [x] Replaced 15-second edit debounce with a **2-hour (`7,200,000 ms`)** automatic background upload schedule (`AUTO_SYNC_INTERVAL_MS`)
- [x] Unit (`102/102`), backup (`27/27`), core (`47/47`), security (`28/28`), and UI (`34/34`) automated test suites passing

### Phase 02A — Owner Mode, Stealth Lock & Offline PIN Reset *(Done)*
- [x] Developer-configured temporary default PIN (`172003`), changeable inside Owner Mode (`scrypt` salted hash)
- [x] Hide `Cloud Backup` and `Emergency` tabs from staff when locked (no visible Owner button)
- [x] Hide topbar Online/Offline & sync tag completely in normal mode (visible only in Owner Mode)
- [x] Stealth unlock trigger (`Ctrl+Shift+J` / `Cmd+Shift+J` or 5-click `PJ` logo) + 10-minute idle auto-lock
- [x] Main-process IPC enforcement blocking cloud/emergency/PIN-change calls while locked (2-hour auto-sync stays active silently)
- [x] Offline TridentCrew HMAC challenge-response PIN reset + private `scripts/owner-reset-code.mjs` CLI
- [x] Replace `BACKUP AND CLEAR` phrase with Owner PIN confirmation for Emergency Backup & Clear Device
- [x] Unit (`109/109`), backup (`27/27`), core (`47/47`), security (`29/29`), and UI (`35/35`) automated tests passing

---

## Remaining Phases

### Phase 03 — Product Master & HSN Code Management *(Pending)*
- [ ] Database migration for `products` table (name, category/metal, default HSN code, default making-charge mode & value, default GST rate)
- [ ] Shared types, validation, repository, and IPC channels for Product CRUD
- [ ] Product Management screen / tab and quick item picker on `BillingPage.tsx` (preserving free-text entry)
- [ ] Searchable HSN master management (extending static `COMMON_HSN` in `shared/defaults.ts`)
- [ ] Unit, integration, security, and UI tests

### Phase 04 — Reporting Centre *(Pending)*
- [ ] Dedicated Reports screen (`ReportsPage.tsx`) with custom date-range filtering
- [ ] Daily Sales Report (bills, taxable value, CGST/SGST/IGST, net/gross weight, Cash/Cheque/Online totals)
- [ ] Monthly Sales Report (consolidated GST filing summary & HSN-wise totals)
- [ ] CSV / PDF report export support
- [ ] Unit, integration, and UI tests

### Phase 05 — Locked Business Identity, Invoice Parity & Docs Refresh *(Pending)*
- [ ] Populate `PENDING` shop identity fields in `shared/business.ts` (Address, PIN, Phone, Email, GSTIN `27ANUPP7076J1Z0`, PAN, Jalgaon Peoples Co-op Bank Ltd. A/c & IFSC)
- [ ] Verify invoice totals block wording/behavior against client paper bill (e.g., `Less Advance` vs. `Discount` / `Amount Paid`)
- [ ] Update `docs/user-manual.html`, `docs/PRODUCTION_READINESS.md`, and regenerate `docs/Prem-Jewellers-Billing-User-Manual.pdf` (`npm run docs`)

### Phase 06 — macOS Packaging, Live QA & Shop Deployment *(Pending)*
- [ ] Live end-to-end test on MacBook with production Google Drive OAuth consent screen (`In production` status)
- [ ] Verify 2-hour auto-sync, 5-snapshot pruning, `Restore From Cloud`, and Quick Erase on real Google Drive
- [ ] Verify physical A4 printing alignment against Prem Jewellers' bill layout
- [ ] Build macOS `.dmg` (`npm run dist:mac`), install on client MacBook, and complete staff training
