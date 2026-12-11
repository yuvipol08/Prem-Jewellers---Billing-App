import { useCallback, useState } from 'react';
import { DEVELOPER } from '@shared/business';
import type { OwnerResetChallenge, OwnerStatus } from '@shared/types';
import { api } from '../lib/api';
import { useToast } from '../lib/useToast';
import { Modal } from './Modal';

interface OwnerUnlockModalProps {
  onUnlocked(status: OwnerStatus): void;
  onClose(): void;
}

export function OwnerUnlockModal({ onUnlocked, onClose }: OwnerUnlockModalProps) {
  const toast = useToast();

  const [mode, setMode] = useState<'unlock' | 'reset'>('unlock');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [challenge, setChallenge] = useState<OwnerResetChallenge | null>(null);
  const [responseCode, setResponseCode] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');

  const submitUnlock = useCallback(async () => {
    if (!pin) {
      setError('Enter the Owner PIN.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api().owner.unlock(pin);
      if (!result.ok || !result.data) {
        setError(result.message ?? 'Could not unlock Owner Mode.');
        return;
      }
      toast.success('Owner Mode unlocked.');
      onUnlocked(result.data);
    } finally {
      setBusy(false);
    }
  }, [pin, onUnlocked, toast]);

  const startReset = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api().owner.requestResetChallenge();
      if (!result.ok || !result.data) {
        setError(result.message ?? 'Could not start PIN recovery.');
        return;
      }
      setChallenge(result.data);
      setResponseCode('');
      setNewPin('');
      setConfirmPin('');
      setMode('reset');
    } finally {
      setBusy(false);
    }
  }, []);

  const submitReset = useCallback(async () => {
    if (!responseCode.trim()) {
      setError('Enter the recovery code from TridentCrew.');
      return;
    }
    if (newPin !== confirmPin) {
      setError('New PIN and confirmation do not match.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api().owner.confirmReset(responseCode, newPin);
      if (!result.ok || !result.data) {
        setError(result.message ?? 'PIN reset failed.');
        return;
      }
      toast.success('Owner PIN updated and Owner Mode unlocked.');
      onUnlocked(result.data);
    } finally {
      setBusy(false);
    }
  }, [responseCode, newPin, confirmPin, onUnlocked, toast]);

  if (mode === 'reset') {
    return (
      <Modal
        title="Offline Owner PIN Reset"
        onClose={busy ? () => undefined : onClose}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setMode('unlock');
                setError('');
              }}
            >
              Back
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void submitReset()}
            >
              {busy ? <span className="spinner" /> : null}
              Reset PIN &amp; Unlock
            </button>
          </>
        }
      >
        <p style={{ marginTop: 0, lineHeight: 1.55 }}>
          Call <strong>{DEVELOPER.name}</strong> on <strong>{DEVELOPER.mobile}</strong> and share
          this one-time challenge code (valid for 10 minutes):
        </p>

        <div
          className="card"
          style={{ textAlign: 'center', padding: '12px 16px', marginBottom: 14 }}
        >
          <div className="mono" style={{ fontSize: 22, fontWeight: 700, letterSpacing: '0.12em' }}>
            {challenge?.challenge ?? '…'}
          </div>
        </div>

        <div className="field-grid" style={{ gridTemplateColumns: '1fr' }}>
          <div className="field">
            <label htmlFor="reset-response">TridentCrew Response Code</label>
            <input
              id="reset-response"
              className="input mono"
              autoFocus
              autoComplete="off"
              value={responseCode}
              placeholder="XXXX-XXXX"
              disabled={busy}
              onChange={(event) => setResponseCode(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="reset-new-pin">New Owner PIN</label>
            <input
              id="reset-new-pin"
              className="input mono"
              type="password"
              autoComplete="off"
              value={newPin}
              disabled={busy}
              onChange={(event) => setNewPin(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="reset-confirm-pin">Confirm New PIN</label>
            <input
              id="reset-confirm-pin"
              className="input mono"
              type="password"
              autoComplete="off"
              value={confirmPin}
              disabled={busy}
              onChange={(event) => setConfirmPin(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !busy) {
                  event.preventDefault();
                  void submitReset();
                }
              }}
            />
          </div>
        </div>

        {error ? (
          <p className="error-text" style={{ marginBottom: 0, marginTop: 10 }}>
            {error}
          </p>
        ) : null}
      </Modal>
    );
  }

  return (
    <Modal
      title="Owner Access"
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => void startReset()}
            style={{ marginRight: 'auto' }}
          >
            Forgot PIN?
          </button>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void submitUnlock()}
          >
            {busy ? <span className="spinner" /> : null}
            Unlock
          </button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="owner-unlock-pin">Enter Owner PIN</label>
        <input
          id="owner-unlock-pin"
          className="input mono"
          type="password"
          autoFocus
          autoComplete="off"
          value={pin}
          disabled={busy}
          onChange={(event) => setPin(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !busy) {
              event.preventDefault();
              void submitUnlock();
            }
          }}
        />
      </div>
      {error ? (
        <p className="error-text" style={{ marginBottom: 0, marginTop: 10 }}>
          {error}
        </p>
      ) : null}
    </Modal>
  );
}
