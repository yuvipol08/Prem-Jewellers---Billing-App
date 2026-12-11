import type {
  AppSettings,
  BackupManifest,
  CloudStatus,
  Customer,
  DashboardSummary,
  Invoice,
  InvoiceFilter,
  InvoiceListRow,
  OperationResult,
  OwnerResetChallenge,
  OwnerStatus,
} from './types';

export interface SaveInvoiceResult {
  id: number;
  invoiceNo: string;
}

export interface PdfResult {
  filePath: string;
}

export interface PrinterChoice {
  name: string;
  displayName: string;
  description: string;
  isDefault: boolean;
}

export interface PrinterList {
  printers: PrinterChoice[];
  /** Preselected printer, and why — so the UI can explain its choice. */
  selected: string;
  reason: string;
  systemDefault: string;
}

export interface PrintRequest {
  copyLabel?: string;
  /** OS printer name. Omit to use the system default. */
  deviceName?: string;
  copies?: number;
  /** Opens the OS print dialog instead of printing straight to the printer. */
  useSystemDialog?: boolean;
}

export interface PrintOutcome {
  printed: boolean;
  cancelled: boolean;
  deviceName: string;
}

export interface EmergencyBackupReport {
  uploadedInvoices: number;
  uploadedCustomers: number;
  verified: boolean;
  /** Google Drive file id / archive name of the uploaded database backup. */
  archiveId: string;
  clearedLocalData: boolean;
}

export interface DriveConnectRequest {
  clientId: string;
  clientSecret: string;
  folderName?: string;
}

export interface DriveConnectResult {
  accountEmail: string;
  folderId: string;
  folderName: string;
}

/** The full surface exposed to the renderer through the context bridge. */
export interface BillingApi {
  app: {
    getVersion(): Promise<string>;
    getPlatform(): Promise<NodeJS.Platform>;
    getDataPath(): Promise<string>;
  };
  settings: {
    get(): Promise<AppSettings>;
    save(settings: AppSettings): Promise<OperationResult>;
  };
  customers: {
    list(search?: string, limit?: number): Promise<Customer[]>;
    get(id: number): Promise<Customer | null>;
    save(customer: Customer): Promise<OperationResult<Customer>>;
    remove(id: number): Promise<OperationResult>;
    history(id: number): Promise<InvoiceListRow[]>;
  };
  invoices: {
    nextNumber(): Promise<string>;
    list(filter: InvoiceFilter): Promise<InvoiceListRow[]>;
    get(id: number): Promise<Invoice | null>;
    save(invoice: Invoice): Promise<OperationResult<SaveInvoiceResult>>;
    cancel(id: number): Promise<OperationResult>;
    remove(id: number): Promise<OperationResult>;
    duplicate(id: number): Promise<OperationResult<Invoice>>;
    canEdit(id: number): Promise<boolean>;
  };
  documents: {
    previewHtml(invoice: Invoice, copyLabel?: string): Promise<string>;
    exportPdf(invoice: Invoice, copyLabel?: string): Promise<OperationResult<PdfResult>>;
    saveAsPdf(invoice: Invoice, copyLabel?: string): Promise<OperationResult<PdfResult>>;
    listPrinters(): Promise<PrinterList>;
    print(invoice: Invoice, request?: PrintRequest): Promise<OperationResult<PrintOutcome>>;
    openFile(filePath: string): Promise<OperationResult>;
    revealFile(filePath: string): Promise<OperationResult>;
  };
  whatsapp: {
    share(invoice: Invoice): Promise<OperationResult<{ mode: 'cloud-api' | 'deep-link' }>>;
  };
  dashboard: {
    summary(): Promise<DashboardSummary>;
  };
  backup: {
    exportLocal(): Promise<OperationResult<{ filePath: string; manifest: BackupManifest }>>;
    importLocal(): Promise<OperationResult<{ invoices: number; customers: number }>>;
    chooseFolder(): Promise<OperationResult<{ folder: string }>>;
    cloudStatus(): Promise<CloudStatus>;
    cloudBackup(): Promise<OperationResult<{ invoices: number; customers: number }>>;
    cloudRestore(): Promise<OperationResult<{ invoices: number; customers: number }>>;
    testCloud(): Promise<OperationResult>;
    emergency(ownerPin: string): Promise<OperationResult<EmergencyBackupReport>>;
    connectDrive(request: DriveConnectRequest): Promise<OperationResult<DriveConnectResult>>;
    disconnectDrive(): Promise<OperationResult>;
    notifyOnline(online: boolean): Promise<void>;
    onStatusChanged(listener: (status: CloudStatus) => void): () => void;
  };
  owner: {
    status(): Promise<OwnerStatus>;
    unlock(pin: string): Promise<OperationResult<OwnerStatus>>;
    lock(): Promise<OperationResult<OwnerStatus>>;
    changePin(currentPin: string, newPin: string): Promise<OperationResult<OwnerStatus>>;
    requestResetChallenge(): Promise<OperationResult<OwnerResetChallenge>>;
    confirmReset(responseCode: string, newPin: string): Promise<OperationResult<OwnerStatus>>;
    onStatusChanged(listener: (status: OwnerStatus) => void): () => void;
  };
  on(channel: 'menu-action', listener: (action: string) => void): () => void;
}

/** IPC channel names, kept in one place so main and preload cannot drift. */
export const IPC = {
  appVersion: 'app:version',
  appPlatform: 'app:platform',
  appDataPath: 'app:data-path',
  settingsGet: 'settings:get',
  settingsSave: 'settings:save',
  customersList: 'customers:list',
  customersGet: 'customers:get',
  customersSave: 'customers:save',
  customersRemove: 'customers:remove',
  customersHistory: 'customers:history',
  invoicesNextNumber: 'invoices:next-number',
  invoicesList: 'invoices:list',
  invoicesGet: 'invoices:get',
  invoicesSave: 'invoices:save',
  invoicesCancel: 'invoices:cancel',
  invoicesRemove: 'invoices:remove',
  invoicesDuplicate: 'invoices:duplicate',
  invoicesCanEdit: 'invoices:can-edit',
  docsPreviewHtml: 'docs:preview-html',
  docsExportPdf: 'docs:export-pdf',
  docsSaveAsPdf: 'docs:save-as-pdf',
  docsPrint: 'docs:print',
  docsListPrinters: 'docs:list-printers',
  docsOpenFile: 'docs:open-file',
  docsRevealFile: 'docs:reveal-file',
  whatsappShare: 'whatsapp:share',
  dashboardSummary: 'dashboard:summary',
  backupExportLocal: 'backup:export-local',
  backupImportLocal: 'backup:import-local',
  backupChooseFolder: 'backup:choose-folder',
  backupCloudStatus: 'backup:cloud-status',
  backupCloudBackup: 'backup:cloud-backup',
  backupCloudRestore: 'backup:cloud-restore',
  backupTestCloud: 'backup:test-cloud',
  backupEmergency: 'backup:emergency',
  backupDriveConnect: 'backup:drive-connect',
  backupDriveDisconnect: 'backup:drive-disconnect',
  backupNotifyOnline: 'backup:notify-online',
  backupStatusChanged: 'backup:status-changed',
  ownerStatus: 'owner:status',
  ownerUnlock: 'owner:unlock',
  ownerLock: 'owner:lock',
  ownerChangePin: 'owner:change-pin',
  ownerResetChallenge: 'owner:reset-challenge',
  ownerResetConfirm: 'owner:reset-confirm',
  ownerStatusChanged: 'owner:status-changed',
  menuAction: 'menu-action',
} as const;
