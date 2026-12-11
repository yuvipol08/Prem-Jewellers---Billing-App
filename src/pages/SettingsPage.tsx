import { useCallback, useEffect, useState } from 'react';
import { DEVELOPER } from '@shared/business';
import type { AppSettings, CloudStatus, MakingChargeMode, OwnerStatus } from '@shared/types';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Modal } from '../components/Modal';
import { api } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { useSettings } from '../lib/SettingsContext';
import { useToast } from '../lib/useToast';

type Section = 'shop' | 'invoice' | 'backup' | 'cloud' | 'whatsapp' | 'emergency';

const PUBLIC_SECTIONS: { id: Section; label: string }[] = [
  { id: 'shop', label: 'Shop Details' },
  { id: 'invoice', label: 'Invoice & Printing' },
  { id: 'backup', label: 'Offline Backup' },
  { id: 'whatsapp', label: 'WhatsApp' },
];

const OWNER_SECTIONS: { id: Section; label: string }[] = [
  { id: 'shop', label: 'Shop Details' },
  { id: 'invoice', label: 'Invoice & Printing' },
  { id: 'backup', label: 'Offline Backup' },
  { id: 'cloud', label: 'Cloud Backup' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'emergency', label: 'Emergency' },
];

export function SettingsPage({
  ownerStatus,
  onDataChanged,
}: {
  ownerStatus: OwnerStatus;
  onDataChanged(): void;
}) {
  const { settings, save, reload } = useSettings();
  const toast = useToast();

  const [draft, setDraft] = useState<AppSettings>(settings);
  const [section, setSection] = useState<Section>('shop');
  const [cloud, setCloud] = useState<CloudStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmEmergency, setConfirmEmergency] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [confirmCloudRestore, setConfirmCloudRestore] = useState(false);
  const [showChangePin, setShowChangePin] = useState(false);
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [pinError, setPinError] = useState('');
  const [dataPath, setDataPath] = useState('');

  useEffect(() => setDraft(settings), [settings]);

  const refreshCloud = useCallback(async () => {
    if (!ownerStatus.unlocked) {
      setCloud(null);
      return;
    }
    setCloud(await api().backup.cloudStatus());
  }, [ownerStatus.unlocked]);

  useEffect(() => {
    if (!ownerStatus.unlocked) {
      if (section === 'cloud' || section === 'emergency') setSection('shop');
      setConfirmEmergency(false);
      setConfirmCloudRestore(false);
      setShowChangePin(false);
    }
  }, [ownerStatus.unlocked, section]);

  useEffect(() => {
    void refreshCloud();
    void api().app.getDataPath().then(setDataPath);
    return api().backup.onStatusChanged((next) => {
      if (ownerStatus.unlocked) setCloud(next);
    });
  }, [refreshCloud, ownerStatus.unlocked]);

  const patchShop = (changes: Partial<AppSettings['shop']>) =>
    setDraft((current) => ({ ...current, shop: { ...current.shop, ...changes } }));
  const patchGoogleDrive = (changes: Partial<AppSettings['googleDrive']>) =>
    setDraft((current) => ({
      ...current,
      googleDrive: { ...current.googleDrive, ...changes },
    }));
  const patchWhatsApp = (changes: Partial<AppSettings['whatsapp']>) =>
    setDraft((current) => ({ ...current, whatsapp: { ...current.whatsapp, ...changes } }));

  const persist = useCallback(async () => {
    setBusy(true);
    try {
      const result = await save(draft);
      if (result.ok) {
        toast.success('Settings saved.');
        await refreshCloud();
      } else {
        toast.error(result.message ?? 'Settings could not be saved.');
      }
    } finally {
      setBusy(false);
    }
  }, [draft, save, toast, refreshCloud]);

  /** Wraps a backup action with a spinner and a single place for error reporting. */
  const run = useCallback(
    async (label: string, action: () => Promise<{ ok: boolean; message?: string }>) => {
      setBusy(true);
      try {
        const result = await action();
        if (result.ok) toast.success(`${label} complete.`);
        else if (!/cancelled/i.test(result.message ?? '')) {
          toast.error(result.message ?? `${label} failed.`);
        }
        return result.ok;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [toast],
  );

  const doEmergency = useCallback(
    async (ownerPin: string) => {
      setBusy(true);
      try {
        const result = await api().backup.emergency(ownerPin);
        if (!result.ok) {
          toast.error(result.message ?? 'Emergency backup failed. Nothing was deleted.');
          return;
        }
        const report = result.data!;
        toast.success(
          `${report.uploadedInvoices} invoices and ${report.uploadedCustomers} customers are safe in the cloud. This device has been cleared.`,
        );
        setConfirmEmergency(false);
        onDataChanged();
        await refreshCloud();
      } finally {
        setBusy(false);
      }
    },
    [toast, onDataChanged, refreshCloud],
  );

  const submitChangePin = useCallback(async () => {
    if (newPin !== confirmPin) {
      setPinError('New PIN and confirmation do not match.');
      return;
    }
    setBusy(true);
    setPinError('');
    try {
      const result = await api().owner.changePin(currentPin, newPin);
      if (!result.ok) {
        setPinError(result.message ?? 'Could not update Owner PIN.');
        return;
      }
      toast.success('Owner PIN updated.');
      setShowChangePin(false);
      setCurrentPin('');
      setNewPin('');
      setConfirmPin('');
    } finally {
      setBusy(false);
    }
  }, [currentPin, newPin, confirmPin, toast]);

  const sections = ownerStatus.unlocked ? OWNER_SECTIONS : PUBLIC_SECTIONS;

  return (
    <div className="page">
      <div className="page-narrow">
        {ownerStatus.unlocked ? (
          <div className="setup-banner" style={{ marginBottom: 12, alignItems: 'center' }}>
            <span>
              <strong>Owner Mode unlocked.</strong>{' '}
              {ownerStatus.usingDefaultPin
                ? 'Still using the temporary default PIN — change it before handing over.'
                : 'Cloud Backup and Emergency controls are visible.'}
            </span>
            <div className="btn-row" style={{ marginLeft: 'auto' }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => {
                  setPinError('');
                  setCurrentPin('');
                  setNewPin('');
                  setConfirmPin('');
                  setShowChangePin(true);
                }}
              >
                Change PIN
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void api().owner.lock()}
              >
                Lock Owner Mode
              </button>
            </div>
          </div>
        ) : null}

        <div className="card">
          <div className="card-head" style={{ gap: 4, flexWrap: 'wrap' }}>
            {sections.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={`btn btn-sm${section === entry.id ? ' btn-primary' : ' btn-ghost'}`}
                onClick={() => setSection(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </div>

          <div className="card-body">
            {section === 'shop' ? (
              <div>
                <div className="note-locked">
                  <strong>These details are fixed in the software.</strong> They print on every
                  invoice, so they are not editable here — a GSTIN or shop name changed by accident
                  would make every later bill non-compliant. Contact {DEVELOPER.name} on{' '}
                  {DEVELOPER.mobile} to change them.
                </div>

                <div className="field-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                  {([
                    ['Shop Name', draft.shop.shopName, 'span 2'],
                    ['Tagline', draft.shop.tagline, ''],
                    ['Address Line 1', draft.shop.addressLine1, ''],
                    ['Address Line 2', draft.shop.addressLine2, ''],
                    ['City', draft.shop.city, ''],
                    ['State', `${draft.shop.stateName} (${draft.shop.stateCode})`, ''],
                    ['PIN Code', draft.shop.pincode, ''],
                    ['Phone', draft.shop.phone, ''],
                    ['Email', draft.shop.email, ''],
                    ['GSTIN', draft.shop.gstin, ''],
                    ['PAN', draft.shop.pan, ''],
                    ['Bank Name', draft.shop.bankName, ''],
                    ['Account No', draft.shop.bankAccount, ''],
                    ['IFSC', draft.shop.bankIfsc, ''],
                    ['UPI ID', draft.shop.upiId, ''],
                  ] as [string, string, string][]).map(([label, value, span]) => (
                    <div className="field locked" key={label} style={span ? { gridColumn: span } : undefined}>
                      <label>
                        {label} <span className="lock-tag">· Fixed</span>
                      </label>
                      <input className="input" readOnly value={value} placeholder="Not yet set" />
                    </div>
                  ))}

                  <div className="field" style={{ gridColumn: 'span 3' }}>
                    <label htmlFor="theme">Appearance</label>
                    <select
                      id="theme"
                      className="select"
                      value={draft.shop.theme}
                      onChange={(event) =>
                        patchShop({ theme: event.target.value as 'light' | 'dark' })
                      }
                    >
                      <option value="light">Light</option>
                      <option value="dark">Dark</option>
                    </select>
                    <span className="hint">The only shop-level preference that is adjustable here.</span>
                  </div>
                </div>

                <div className="credit" style={{ marginTop: 18, borderTop: '1px solid var(--border)' }}>
                  <span>
                    <strong>{DEVELOPER.credit}</strong>
                  </span>
                  <span>Mobile: {DEVELOPER.mobile}</span>
                  <span>Email: {DEVELOPER.email}</span>
                </div>
              </div>
            ) : null}

            {section === 'invoice' ? (
              <div className="field-grid" style={{ gridTemplateColumns: '1fr 1fr 1fr' }}>
                <div className="field">
                  <label htmlFor="prefix">Invoice Prefix</label>
                  <input
                    id="prefix"
                    className="input mono"
                    value={draft.shop.invoicePrefix}
                    onChange={(event) => patchShop({ invoicePrefix: event.target.value })}
                  />
                  <span className="hint">
                    Numbers look like{' '}
                    <strong className="mono">
                      {draft.shop.resetNumberYearly
                        ? `${draft.shop.invoicePrefix}/25-26/0001`
                        : `${draft.shop.invoicePrefix}-0001`}
                    </strong>
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="start-no">Start Number</label>
                  <input
                    id="start-no"
                    className="input num"
                    type="number"
                    min="1"
                    value={draft.shop.invoiceStartNumber}
                    onChange={(event) =>
                      patchShop({ invoiceStartNumber: Number(event.target.value) || 1 })
                    }
                  />
                </div>
                <div className="field">
                  <label htmlFor="reset-yearly">Numbering</label>
                  <select
                    id="reset-yearly"
                    className="select"
                    value={draft.shop.resetNumberYearly ? 'yes' : 'no'}
                    onChange={(event) =>
                      patchShop({ resetNumberYearly: event.target.value === 'yes' })
                    }
                  >
                    <option value="yes">Restart each financial year</option>
                    <option value="no">Continuous</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="gst-rate">Default GST Rate (%)</label>
                  <input
                    id="gst-rate"
                    className="input num"
                    type="number"
                    min="0"
                    step="0.5"
                    value={draft.shop.defaultGstRate}
                    onChange={(event) =>
                      patchShop({ defaultGstRate: Number(event.target.value) || 0 })
                    }
                  />
                  <span className="hint">Gold and silver jewellery is 3%.</span>
                </div>
                <div className="field">
                  <label htmlFor="hsn">Default HSN Code</label>
                  <input
                    id="hsn"
                    className="input mono"
                    value={draft.shop.defaultHsnCode}
                    onChange={(event) => patchShop({ defaultHsnCode: event.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="mc-mode">Default Making Charge</label>
                  <select
                    id="mc-mode"
                    className="select"
                    value={draft.shop.defaultMakingChargeMode}
                    onChange={(event) =>
                      patchShop({
                        defaultMakingChargeMode: event.target.value as MakingChargeMode,
                      })
                    }
                  >
                    <option value="flat">Flat amount (₹)</option>
                    <option value="per_gram">Per gram (₹/g)</option>
                    <option value="percent">Percent of metal value (%)</option>
                  </select>
                </div>
                <div className="field locked" style={{ gridColumn: 'span 3' }}>
                  <label>
                    Terms &amp; Conditions (printed on the bill) <span className="lock-tag">· Fixed</span>
                  </label>
                  <textarea className="textarea" readOnly value={draft.shop.termsAndConditions} />
                </div>
                <div className="field locked" style={{ gridColumn: 'span 2' }}>
                  <label>
                    Declaration <span className="lock-tag">· Fixed</span>
                  </label>
                  <textarea className="textarea" readOnly value={draft.shop.declaration} />
                </div>
                <div className="field locked">
                  <label>
                    Signature Label <span className="lock-tag">· Fixed</span>
                  </label>
                  <input className="input" readOnly value={draft.shop.signatureLabel} />
                </div>
              </div>
            ) : null}

            {section === 'backup' ? (
              <div>
                <p className="hint" style={{ marginTop: 0 }}>
                  Every bill is stored on this computer at{' '}
                  <span className="mono">{dataPath || '…'}</span>. Offline backups are plain
                  JSON files you can copy to a pen drive.
                </p>

                <div className="btn-row" style={{ marginTop: 14 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={() =>
                      void run('Backup', () => api().backup.exportLocal()).then((ok) => {
                        if (ok) onDataChanged();
                      })
                    }
                  >
                    Save Backup File
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => setConfirmRestore(true)}
                  >
                    Restore From File
                  </button>
                </div>

                <div className="divider" />

                <div className="field-grid" style={{ gridTemplateColumns: '2fr 1fr' }}>
                  <div className="field">
                    <label htmlFor="backup-folder">Automatic Backup Folder</label>
                    <input
                      id="backup-folder"
                      className="input"
                      readOnly
                      value={draft.shop.localBackupFolder || 'Not set'}
                    />
                  </div>
                  <div className="field">
                    <label>&nbsp;</label>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={async () => {
                        const result = await api().backup.chooseFolder();
                        if (result.ok && result.data) {
                          patchShop({ localBackupFolder: result.data.folder });
                        }
                      }}
                    >
                      Choose Folder…
                    </button>
                  </div>
                  <div className="field" style={{ gridColumn: 'span 2' }}>
                    <label htmlFor="auto-backup">On Closing the App</label>
                    <select
                      id="auto-backup"
                      className="select"
                      value={draft.shop.autoBackupOnExit ? 'yes' : 'no'}
                      onChange={(event) =>
                        patchShop({ autoBackupOnExit: event.target.value === 'yes' })
                      }
                    >
                      <option value="no">Do nothing</option>
                      <option value="yes">Write a backup to the folder above</option>
                    </select>
                  </div>
                </div>
              </div>
            ) : null}

            {section === 'cloud' ? (
              <div>
                <p className="hint" style={{ marginTop: 0 }}>
                  Cloud backup saves your unencrypted SQLite database file (
                  <span className="mono">prem-jewellers.db</span>) to your own Google Drive, keeping
                  the last 5 snapshots and automatically deleting older ones. When Automatic Upload is
                  on, changes sync automatically every 2 hours while online.
                </p>

                <div className="field-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
                  <div className="field">
                    <label htmlFor="gd-enabled">Cloud Backup</label>
                    <select
                      id="gd-enabled"
                      className="select"
                      value={draft.googleDrive.enabled ? 'on' : 'off'}
                      onChange={(event) =>
                        patchGoogleDrive({ enabled: event.target.value === 'on' })
                      }
                    >
                      <option value="off">Off</option>
                      <option value="on">On</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="gd-autosync">Automatic Background Upload</label>
                    <select
                      id="gd-autosync"
                      className="select"
                      value={draft.googleDrive.autoSync ? 'on' : 'off'}
                      onChange={(event) =>
                        patchGoogleDrive({ autoSync: event.target.value === 'on' })
                      }
                    >
                      <option value="on">Every 2 hours (when online)</option>
                      <option value="off">Manual only</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="gd-client-id">Google OAuth Client ID</label>
                    <input
                      id="gd-client-id"
                      className="input mono"
                      placeholder="xxxx.apps.googleusercontent.com"
                      value={draft.googleDrive.clientId}
                      onChange={(event) => patchGoogleDrive({ clientId: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="gd-client-secret">Google OAuth Client Secret</label>
                    <input
                      id="gd-client-secret"
                      className="input mono"
                      type="password"
                      autoComplete="off"
                      value={draft.googleDrive.clientSecret}
                      onChange={(event) => patchGoogleDrive({ clientSecret: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="gd-folder">Google Drive Folder Name</label>
                    <input
                      id="gd-folder"
                      className="input"
                      value={draft.googleDrive.folderName}
                      onChange={(event) =>
                        patchGoogleDrive({ folderName: event.target.value, folderId: '' })
                      }
                    />
                  </div>
                  <div className="field">
                    <label>Google Account</label>
                    <input
                      className="input"
                      readOnly
                      value={
                        draft.googleDrive.refreshToken
                          ? draft.googleDrive.accountEmail || 'Connected'
                          : 'Not connected'
                      }
                    />
                  </div>
                </div>

                <div className="btn-row" style={{ marginTop: 14, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await save(draft);
                        const result = await api().backup.connectDrive({
                          clientId: draft.googleDrive.clientId,
                          clientSecret: draft.googleDrive.clientSecret,
                          folderName: draft.googleDrive.folderName,
                        });
                        if (result.ok && result.data) {
                          toast.success(
                            `Connected Google Drive${result.data.accountEmail ? ` (${result.data.accountEmail})` : ''}.`,
                          );
                          await reload();
                          await refreshCloud();
                        } else {
                          toast.error(result.message ?? 'Google Drive connection failed.');
                        }
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {draft.googleDrive.refreshToken
                      ? 'Reconnect Google Drive…'
                      : 'Connect Google Drive…'}
                  </button>
                  {draft.googleDrive.refreshToken ? (
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={async () => {
                        const result = await run('Disconnect', () => api().backup.disconnectDrive());
                        if (result) {
                          await reload();
                          await refreshCloud();
                        }
                      }}
                    >
                      Disconnect
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => void run('Connection test', () => api().backup.testCloud())}
                  >
                    Test Connection
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() =>
                      void run('Cloud backup', () => api().backup.cloudBackup()).then(refreshCloud)
                    }
                  >
                    Back Up Now
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => setConfirmCloudRestore(true)}
                  >
                    Restore From Cloud
                  </button>
                </div>

                {cloud ? (
                  <p className="hint" style={{ marginTop: 12 }}>
                    Last cloud backup: <strong>{formatDateTime(cloud.lastBackupAt)}</strong>
                    {cloud.syncing
                      ? ' · uploading database…'
                      : cloud.pendingChanges > 0
                        ? ` · ${cloud.pendingChanges} invoice(s) changed since then`
                        : ' · up to date'}
                    {cloud.lastError ? ` · Last error: ${cloud.lastError}` : ''}
                  </p>
                ) : null}
              </div>
            ) : null}

            {section === 'whatsapp' ? (
              <div>
                <p className="hint" style={{ marginTop: 0 }}>
                  Without the Cloud API, sharing opens WhatsApp on the customer&apos;s chat with the
                  message ready and highlights the PDF for you to attach. With it configured, the
                  PDF is delivered automatically.
                </p>

                <div className="field-grid" style={{ gridTemplateColumns: '1fr 1fr' }}>
                  <div className="field">
                    <label htmlFor="wa-mode">Sending Mode</label>
                    <select
                      id="wa-mode"
                      className="select"
                      value={draft.whatsapp.useCloudApi ? 'api' : 'link'}
                      onChange={(event) =>
                        patchWhatsApp({ useCloudApi: event.target.value === 'api' })
                      }
                    >
                      <option value="link">Open WhatsApp (manual attach)</option>
                      <option value="api">WhatsApp Cloud API (automatic)</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="wa-country">Default Country Code</label>
                    <input
                      id="wa-country"
                      className="input mono"
                      value={draft.whatsapp.defaultCountryCode}
                      onChange={(event) =>
                        patchWhatsApp({ defaultCountryCode: event.target.value })
                      }
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="wa-phone-id">Phone Number ID</label>
                    <input
                      id="wa-phone-id"
                      className="input mono"
                      disabled={!draft.whatsapp.useCloudApi}
                      value={draft.whatsapp.phoneNumberId}
                      onChange={(event) => patchWhatsApp({ phoneNumberId: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="wa-token">Access Token</label>
                    <input
                      id="wa-token"
                      className="input"
                      type="password"
                      autoComplete="off"
                      disabled={!draft.whatsapp.useCloudApi}
                      value={draft.whatsapp.accessToken}
                      onChange={(event) => patchWhatsApp({ accessToken: event.target.value })}
                    />
                  </div>
                  <div className="field" style={{ gridColumn: 'span 2' }}>
                    <label htmlFor="wa-template">Message</label>
                    <textarea
                      id="wa-template"
                      className="textarea"
                      value={draft.whatsapp.messageTemplate}
                      onChange={(event) => patchWhatsApp({ messageTemplate: event.target.value })}
                    />
                    <span className="hint">
                      Available: {'{customerName}'} {'{shopName}'} {'{invoiceNo}'} {'{invoiceDate}'}{' '}
                      {'{grandTotal}'}
                    </span>
                  </div>
                </div>
              </div>
            ) : null}

            {section === 'emergency' ? (
              <div>
                <div
                  className="card"
                  style={{ borderColor: 'var(--danger)', background: 'var(--danger-bg)' }}
                >
                  <div className="card-body">
                    <h3 style={{ margin: '0 0 8px', color: 'var(--danger)' }}>
                      Emergency Backup &amp; Clear Device
                    </h3>
                    <p style={{ margin: '0 0 10px', lineHeight: 1.65 }}>
                      Uploads your complete database file (<span className="mono">prem-jewellers.db</span>) to
                      your Google Drive, reads the upload back to prove it arrived intact, and only
                      then erases all business records from this computer. Your shop settings and
                      Google Drive connection stay, so the app keeps working.
                    </p>
                    <p style={{ margin: '0 0 14px', lineHeight: 1.65 }}>
                      <strong>If the upload or the verification fails, nothing is deleted.</strong>{' '}
                      You can bring everything back later with <em>Restore From Cloud</em>.
                    </p>
                    <button
                      type="button"
                      className="btn btn-danger btn-lg"
                      disabled={busy || !cloud?.configured}
                      onClick={() => setConfirmEmergency(true)}
                    >
                      Emergency Backup &amp; Clear Device
                    </button>
                    {!cloud?.configured ? (
                      <p className="error-text" style={{ marginBottom: 0, marginTop: 10 }}>
                        Set up and test Cloud Backup first — records can only be cleared once they
                        are safely uploaded.
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}
          </div>

          {section !== 'emergency' ? (
            <div className="items-foot">
              <span className="hint">Changes apply to new bills and reprints immediately.</span>
              <div style={{ marginLeft: 'auto' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void persist()}
                >
                  {busy ? <span className="spinner" /> : null}
                  Save Settings
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>

      {confirmRestore ? (
        <ConfirmDialog
          title="Restore From Backup File"
          confirmLabel="Choose File…"
          message={
            'Records from the backup file will be merged into this device.\n\n' +
            'Invoices with the same number and customers with the same mobile are updated rather than duplicated.'
          }
          onCancel={() => setConfirmRestore(false)}
          onConfirm={() => {
            setConfirmRestore(false);
            void run('Restore', () => api().backup.importLocal()).then((ok) => {
              if (ok) onDataChanged();
            });
          }}
        />
      ) : null}

      {confirmCloudRestore ? (
        <ConfirmDialog
          title="Restore Database From Google Drive"
          confirmLabel="Download & Restore"
          message={
            'This will download the latest database file from your Google Drive and replace the ' +
            'records currently stored on this device.\n\n' +
            'Your Google Drive connection and WhatsApp settings on this computer will be preserved.'
          }
          onCancel={() => setConfirmCloudRestore(false)}
          onConfirm={() => {
            setConfirmCloudRestore(false);
            void run('Cloud restore', () => api().backup.cloudRestore()).then(async (ok) => {
              if (ok) {
                await reload();
                onDataChanged();
              }
              await refreshCloud();
            });
          }}
        />
      ) : null}

      {confirmEmergency ? (
        <ConfirmDialog
          title="Emergency Backup & Clear Device"
          danger
          busy={busy}
          confirmLabel="Upload, Verify & Clear"
          requirePin
          message={
            'This will upload your database file to Google Drive, download and verify it, ' +
            'and then permanently erase all business records from this computer.\n\n' +
            'Nothing is deleted unless the upload is verified first.'
          }
          onCancel={() => setConfirmEmergency(false)}
          onConfirm={(pin) => void doEmergency(pin ?? '')}
        />
      ) : null}

      {showChangePin ? (
        <Modal
          title="Change Owner PIN"
          onClose={busy ? () => undefined : () => setShowChangePin(false)}
          footer={
            <>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => setShowChangePin(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void submitChangePin()}
              >
                {busy ? <span className="spinner" /> : null}
                Save New PIN
              </button>
            </>
          }
        >
          <div className="field-grid" style={{ gridTemplateColumns: '1fr' }}>
            <div className="field">
              <label htmlFor="pin-current">Current Owner PIN</label>
              <input
                id="pin-current"
                className="input mono"
                type="password"
                autoFocus
                autoComplete="off"
                value={currentPin}
                disabled={busy}
                onChange={(event) => setCurrentPin(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="pin-new">New Owner PIN</label>
              <input
                id="pin-new"
                className="input mono"
                type="password"
                autoComplete="off"
                value={newPin}
                disabled={busy}
                onChange={(event) => setNewPin(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="pin-confirm">Confirm New PIN</label>
              <input
                id="pin-confirm"
                className="input mono"
                type="password"
                autoComplete="off"
                value={confirmPin}
                disabled={busy}
                onChange={(event) => setConfirmPin(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !busy) {
                    event.preventDefault();
                    void submitChangePin();
                  }
                }}
              />
            </div>
          </div>
          {pinError ? (
            <p className="error-text" style={{ marginBottom: 0, marginTop: 10 }}>
              {pinError}
            </p>
          ) : null}
        </Modal>
      ) : null}
    </div>
  );
}
