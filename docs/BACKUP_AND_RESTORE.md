# Backup & Restore Guide

Everything about protecting Prem Jewellers' records. Read this before using the Emergency button.

Software by **TridentCrew** — 9096310817 · contact@tridentcrew.com

## Where the records are

One file on the billing computer:

```
Windows   %APPDATA%\Prem Jewellers Billing\prem-jewellers.db
macOS     ~/Library/Application Support/Prem Jewellers Billing/prem-jewellers.db
```

You will also see `-wal` and `-shm` files beside it. That is normal write-ahead logging; they are
folded back into the main file when the app closes cleanly. Copy all three, or better, use
**Save Backup File**.

> The database is **not encrypted**. Anyone with access to the computer's files can read it with
> a free SQLite tool. This is why the Emergency wipe exists, and why the machine should have a
> Windows password.

## The three kinds of backup

| Kind | What it does | When |
| --- | --- | --- |
| **Offline backup file** | Writes one JSON file with every bill, customer and setting, plus a checksum | Daily |
| **Cloud backup** | Uploads the unencrypted `prem-jewellers.db` file to the shop's Google Drive | Automatic when online, or on demand |
| **Emergency Backup & Clear** | Uploads the `.db` file, verifies it, then erases the device | Only in an emergency |

Credentials are **never** included in any backup — the Google Drive OAuth secrets and WhatsApp
token are stripped out before anything is written or uploaded.

## Daily: offline backup

1. **Backup & Settings** (`Ctrl+5`) → **Offline Backup**
2. **Save Backup File**
3. Save onto a pen drive. Keep the pen drive away from the shop.

To automate it: set **Automatic Backup Folder** to the pen drive or a synced folder (Google
Drive, OneDrive), and set **On Closing the App** to write a backup. A file is then written every
time the software closes.

Keep at least a week of files. They are small.

## Restoring from a file

1. **Offline Backup** → **Restore From File**
2. Choose the backup file.

The file's checksum is verified first; a damaged or edited file is refused rather than
half-imported. Restoring is safe to repeat — bills are matched by invoice number and customers by
mobile number, so importing the same backup twice does not double the books.

## Owner Mode (Hidden Cloud & Emergency Controls)

**Cloud Backup** and **Emergency** are hidden from counter staff by default, and the topbar
Online/Offline & sync badge is completely hidden in normal mode (visible only when Owner Mode is unlocked).

- **Unlock:** Press `Ctrl+Shift+J` (`Cmd+Shift+J` on macOS) or click the **PJ** logo 5 times quickly,
  then enter the Owner PIN (temporary default PIN: `172003` — change it right away using **Change PIN**).
- **Auto-lock:** Owner Mode locks automatically after 10 minutes of inactivity, or immediately via **Lock Owner Mode**.
- **Forgot PIN (offline reset):** Click **Forgot PIN?** in the unlock prompt, call **TridentCrew**
  (`9096310817`) with the 8-character Challenge Code, and enter the one-time Response Code to set a new PIN.

## Setting up cloud backup (Google Drive)

One-time setup, needs a Google account and a Google Cloud OAuth Desktop client.

1. In [Google Cloud Console](https://console.cloud.google.com), enable the **Google Drive API**.
2. Configure the OAuth consent screen (External or Internal) and add the `.../auth/drive.file` scope.
3. Create an **OAuth 2.0 Client ID** of type **Desktop app** and copy the **Client ID** and **Client Secret**.
4. In the app: **Backup & Settings → Cloud Backup**, enter the **Google OAuth Client ID**, **Client Secret**, and **Google Drive Folder Name** (default `Prem Jewellers Backups`).
5. Click **Connect Google Drive…**, sign in with the shop's Google account in the browser, and allow access.
6. Choose whether **Automatic Background Upload** is **Every 2 hours (when online)** or **Manual only**, then click **Save Settings**.
7. Click **Test Connection**

**Test Connection** uploads a small probe file to the Google Drive folder, reads it back, and compares SHA-256 checksums. It must report success before you rely on any of this.

### Using it

- **Automatic Background Upload** — when enabled, new or edited bills automatically upload a new `.db` snapshot every **2 hours** whenever internet is available.
- **Back Up Now** — uploads a fresh, credential-free `.db` snapshot immediately.
- **Retention** — Google Drive automatically keeps only the **last 5** `.db` snapshots in your backup folder and deletes older ones.
- **Restore From Cloud** — downloads the newest `.db` snapshot from Google Drive, verifies its integrity, and restores it onto this machine (preserving local Google Drive and WhatsApp credentials).

## Emergency Backup & Clear Device

**This permanently erases all bills and customers from the computer.** Use it only if the machine
may be seen by someone who should not see the records.

### What it does, in order

1. Exports a standalone, credential-free copy of `prem-jewellers.db` and uploads it to Google Drive
   as a timestamped `prem-jewellers-emergency-<timestamp>.db` snapshot.
2. Downloads the uploaded emergency `.db` file back, verifies its SHA-256 checksum, and runs SQLite
   `PRAGMA integrity_check` + row-count verification.
3. **Only if that verification passes**, prunes snapshots beyond the latest 5 and erases everything from the computer.

If the upload fails, or the verification fails, **nothing is deleted** and you are told why.

### How the erase works

It is a real erase, not a hide. The app turns on SQLite's `secure_delete` so freed pages are
zeroed rather than just unlinked, deletes everything in one transaction, checkpoints the
write-ahead log, rebuilds the database with `VACUUM`, and checkpoints again. This sequence was
verified by inspecting the raw database bytes afterwards — the records are genuinely gone from
the `.db`, `-wal` and `-shm` files.

Shop settings survive, so the software works normally straight afterwards.

### Rehearse it before you ever need it

Do this once, on test data, before the shop relies on it.

1. Save an offline backup file.
2. Copy `prem-jewellers.db` to the Desktop as a second safety net.
3. Set **Google Drive Folder Name** to `Prem Jewellers Test Backups` so nothing mixes with real data.
4. **Test Connection** — must pass.
5. **Back Up Now** — then confirm `prem-jewellers-snapshot-*.db` appears in that Google Drive folder.
6. **Emergency Backup & Clear Device** → enter your **Owner PIN** → confirm.
7. Confirm the app is empty but Settings survived.
8. **Restore From Cloud** — everything comes back.
9. Set the folder name back to `Prem Jewellers Backups`.

### There is no undo

Once cleared, the cloud copy is the only copy. Never press this button unless **Test Connection**
and a full restore drill have both succeeded.

## Recovering after a disaster

**The computer died, you have a backup file:** install the software on the new machine, complete
the shop settings, then **Restore From File**.

**The computer died, you have cloud backup:** install, connect the same Google Drive account and
folder in Settings, then **Restore From Cloud**.

**You have neither:** the records are gone. This is why the daily routine matters.

## Backup routine at a glance

| When | Do this |
| --- | --- |
| Every day, at closing | Save Backup File to the pen drive (or let it happen automatically) |
| Every week | Back Up Now to the cloud |
| Every month | Test a restore onto a spare machine — a backup you have never restored is not a backup |
| Before any software update | Save a backup file |

---

## Support

Built and maintained by **TridentCrew**.

| | |
| --- | --- |
| Mobile | 9096310817 |
| Email | contact@tridentcrew.com |
