import { BrowserWindow, app, ipcMain } from 'electron';
import { IPC, type DriveConnectRequest } from '../../shared/api';
import type {
  AppSettings,
  Customer,
  Invoice,
  InvoiceFilter,
  OperationResult,
} from '../../shared/types';
import { getDatabasePath } from './db/connection';
import {
  customerHistory,
  deleteCustomer,
  getCustomer,
  listCustomers,
  saveCustomer,
} from './db/customers';
import { dashboardSummary } from './db/dashboard';
import {
  canEditInvoice,
  cancelInvoice,
  deleteInvoice,
  duplicateInvoice,
  getInvoice,
  listInvoices,
  nextInvoiceNumber,
  saveInvoice,
} from './db/invoices';
import { getOwnerPinHash, getSettings, saveSettings, setOwnerPinHash } from './db/settings';
import {
  chooseBackupFolder,
  cloudBackup,
  cloudRestore,
  cloudStatus,
  disconnectDriveAccount,
  emergencyBackupAndClear,
  exportLocalBackup,
  importLocalBackup,
  notifyLocalDataChanged,
  notifyOnlineStatus,
  onCloudStatusChange,
  saveDriveConnection,
  scheduleNextAutoSync,
} from './services/backup';
import { clearCloudSession, testCloudConnection } from './services/cloud';
import { connectGoogleDriveOAuth } from './services/googleAuth';
import {
  changeOwnerPin,
  configureOwnerPinStore,
  createResetChallenge,
  getOwnerStatus,
  lockOwnerSession,
  onOwnerStatusChange,
  requireOwnerUnlocked,
  resetPinWithChallenge,
  unlockOwnerSession,
} from './services/ownerAuth';
import {
  buildInvoiceHtml,
  exportInvoicePdf,
  listPrinters,
  openPath,
  printInvoice,
  revealPath,
  saveInvoicePdfAs,
  type PrintRequest,
} from './services/documents';
import { shareInvoiceOnWhatsApp } from './services/whatsapp';

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Wraps a handler so the renderer always receives `{ ok, message, data }`
 * instead of a rejected promise. An unexpected failure surfaces as a readable
 * message on screen rather than an unhandled rejection in the console.
 */
function guarded<TArgs extends unknown[], TResult>(
  handler: (...args: TArgs) => TResult | Promise<TResult>,
): (...args: TArgs) => Promise<OperationResult<TResult>> {
  return async (...args: TArgs) => {
    try {
      const data = await handler(...args);
      return { ok: true, data };
    } catch (error) {
      console.error('[ipc]', error);
      return { ok: false, message: errorMessage(error) };
    }
  };
}

function focusedWindow(): BrowserWindow | null {
  return BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
}

export function registerIpcHandlers(): void {
  configureOwnerPinStore({
    readHash: getOwnerPinHash,
    writeHash: setOwnerPinHash,
  });

  onCloudStatusChange((status) => {
    const visibleStatus = getOwnerStatus().unlocked
      ? status
      : {
          configured: false,
          autoSync: false,
          syncing: false,
          accountEmail: '',
          lastBackupAt: null,
          lastSyncAt: null,
          lastError: null,
          pendingChanges: 0,
        };
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.backupStatusChanged, visibleStatus);
      }
    }
  });

  onOwnerStatusChange((status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send(IPC.ownerStatusChanged, status);
      }
    }
  });

  // ------------------------------------------------------------------- app
  ipcMain.handle(IPC.appVersion, () => app.getVersion());
  ipcMain.handle(IPC.appPlatform, () => process.platform);
  ipcMain.handle(IPC.appDataPath, () => getDatabasePath());

  // -------------------------------------------------------------- settings
  ipcMain.handle(IPC.settingsGet, () => getSettings());
  ipcMain.handle(
    IPC.settingsSave,
    guarded((_event: unknown, settings: AppSettings) => {
      const current = getSettings();
      const next = getOwnerStatus().unlocked
        ? settings
        : { ...settings, googleDrive: current.googleDrive };
      const saved = saveSettings(next);
      // Credentials may have changed — drop any cached Google OAuth token.
      clearCloudSession();
      scheduleNextAutoSync();
      return saved;
    }),
  );

  // ------------------------------------------------------------- customers
  ipcMain.handle(IPC.customersList, (_event, search: string, limit: number) =>
    listCustomers(search, limit),
  );
  ipcMain.handle(IPC.customersGet, (_event, id: number) => getCustomer(id));
  ipcMain.handle(
    IPC.customersSave,
    guarded((_event: unknown, customer: Customer) => {
      const saved = saveCustomer(customer);
      notifyLocalDataChanged();
      return saved;
    }),
  );
  ipcMain.handle(
    IPC.customersRemove,
    guarded((_event: unknown, id: number) => {
      deleteCustomer(id);
      notifyLocalDataChanged();
    }),
  );
  ipcMain.handle(IPC.customersHistory, (_event, id: number) => customerHistory(id));

  // -------------------------------------------------------------- invoices
  ipcMain.handle(IPC.invoicesNextNumber, () => nextInvoiceNumber());
  ipcMain.handle(IPC.invoicesList, (_event, filter: InvoiceFilter) => listInvoices(filter));
  ipcMain.handle(IPC.invoicesGet, (_event, id: number) => getInvoice(id));
  ipcMain.handle(
    IPC.invoicesSave,
    guarded((_event: unknown, invoice: Invoice) => {
      const saved = saveInvoice(invoice);
      notifyLocalDataChanged();
      return saved;
    }),
  );
  ipcMain.handle(
    IPC.invoicesCancel,
    guarded((_event: unknown, id: number) => {
      cancelInvoice(id);
      notifyLocalDataChanged();
    }),
  );
  ipcMain.handle(
    IPC.invoicesRemove,
    guarded((_event: unknown, id: number) => {
      deleteInvoice(id);
      notifyLocalDataChanged();
    }),
  );
  ipcMain.handle(
    IPC.invoicesDuplicate,
    guarded((_event: unknown, id: number) => {
      const copy = duplicateInvoice(id);
      if (!copy) throw new Error('That invoice could not be found.');
      return copy;
    }),
  );
  ipcMain.handle(IPC.invoicesCanEdit, (_event, id: number) => canEditInvoice(id));

  // ------------------------------------------------------------- documents
  ipcMain.handle(IPC.docsPreviewHtml, (_event, invoice: Invoice, copyLabel?: string) =>
    buildInvoiceHtml(invoice, copyLabel, true),
  );
  ipcMain.handle(
    IPC.docsExportPdf,
    guarded(async (_event: unknown, invoice: Invoice, copyLabel?: string) => ({
      filePath: await exportInvoicePdf(invoice, copyLabel),
    })),
  );
  ipcMain.handle(
    IPC.docsSaveAsPdf,
    guarded(async (_event: unknown, invoice: Invoice, copyLabel?: string) => {
      const filePath = await saveInvoicePdfAs(focusedWindow(), invoice, copyLabel);
      if (!filePath) throw new Error('Save cancelled.');
      return { filePath };
    }),
  );
  ipcMain.handle(IPC.docsListPrinters, () => listPrinters());
  ipcMain.handle(
    IPC.docsPrint,
    guarded((_event: unknown, invoice: Invoice, request?: PrintRequest) =>
      printInvoice(invoice, request),
    ),
  );
  ipcMain.handle(
    IPC.docsOpenFile,
    guarded((_event: unknown, filePath: string) => openPath(filePath)),
  );
  ipcMain.handle(
    IPC.docsRevealFile,
    guarded((_event: unknown, filePath: string) => {
      revealPath(filePath);
    }),
  );

  // -------------------------------------------------------------- whatsapp
  ipcMain.handle(
    IPC.whatsappShare,
    guarded(async (_event: unknown, invoice: Invoice) => {
      const result = await shareInvoiceOnWhatsApp(invoice);
      return { mode: result.mode };
    }),
  );

  // ------------------------------------------------------------- dashboard
  ipcMain.handle(IPC.dashboardSummary, () => dashboardSummary());

  // ---------------------------------------------------------------- backup
  ipcMain.handle(
    IPC.backupExportLocal,
    guarded(async () => {
      const result = await exportLocalBackup(focusedWindow());
      if (!result) throw new Error('Backup cancelled.');
      return result;
    }),
  );
  ipcMain.handle(
    IPC.backupImportLocal,
    guarded(async () => {
      const result = await importLocalBackup(focusedWindow());
      if (!result) throw new Error('Restore cancelled.');
      return result;
    }),
  );
  ipcMain.handle(
    IPC.backupChooseFolder,
    guarded(async () => {
      const folder = await chooseBackupFolder(focusedWindow());
      if (!folder) throw new Error('No folder selected.');
      return { folder };
    }),
  );
  ipcMain.handle(IPC.backupCloudStatus, () => {
    if (!getOwnerStatus().unlocked) {
      return {
        configured: false,
        autoSync: false,
        syncing: false,
        accountEmail: '',
        lastBackupAt: null,
        lastSyncAt: null,
        lastError: null,
        pendingChanges: 0,
      };
    }
    return cloudStatus();
  });
  ipcMain.handle(
    IPC.backupCloudBackup,
    guarded(() => {
      requireOwnerUnlocked();
      return cloudBackup('manual');
    }),
  );
  ipcMain.handle(
    IPC.backupCloudRestore,
    guarded(() => {
      requireOwnerUnlocked();
      return cloudRestore();
    }),
  );
  ipcMain.handle(
    IPC.backupTestCloud,
    guarded(() => {
      requireOwnerUnlocked();
      return testCloudConnection(getSettings().googleDrive);
    }),
  );
  ipcMain.handle(
    IPC.backupEmergency,
    guarded((_event: unknown, ownerPin: string) => {
      requireOwnerUnlocked();
      return emergencyBackupAndClear(ownerPin);
    }),
  );
  ipcMain.handle(
    IPC.backupDriveConnect,
    guarded(async (_event: unknown, request: DriveConnectRequest) => {
      requireOwnerUnlocked();
      const auth = await connectGoogleDriveOAuth(request.clientId, request.clientSecret);
      const saved = await saveDriveConnection({
        clientId: request.clientId,
        clientSecret: request.clientSecret,
        refreshToken: auth.refreshToken,
        accountEmail: auth.accountEmail,
        folderName: request.folderName,
      });
      scheduleNextAutoSync();
      return saved;
    }),
  );
  ipcMain.handle(
    IPC.backupDriveDisconnect,
    guarded(() => {
      requireOwnerUnlocked();
      disconnectDriveAccount();
    }),
  );
  ipcMain.handle(IPC.backupNotifyOnline, (_event, online: boolean) => {
    notifyOnlineStatus(Boolean(online));
  });

  // ------------------------------------------------------------------ owner
  ipcMain.handle(IPC.ownerStatus, () => getOwnerStatus());
  ipcMain.handle(
    IPC.ownerUnlock,
    guarded((_event: unknown, pin: string) => unlockOwnerSession(pin)),
  );
  ipcMain.handle(
    IPC.ownerLock,
    guarded(() => lockOwnerSession()),
  );
  ipcMain.handle(
    IPC.ownerChangePin,
    guarded((_event: unknown, currentPin: string, newPin: string) =>
      changeOwnerPin(currentPin, newPin),
    ),
  );
  ipcMain.handle(
    IPC.ownerResetChallenge,
    guarded(() => createResetChallenge()),
  );
  ipcMain.handle(
    IPC.ownerResetConfirm,
    guarded((_event: unknown, responseCode: string, newPin: string) =>
      resetPinWithChallenge(responseCode, newPin),
    ),
  );
}
