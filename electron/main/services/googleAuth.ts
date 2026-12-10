import crypto from 'node:crypto';
import http from 'node:http';
import { shell } from 'electron';
import {
  buildGoogleAuthUrl,
  createPkcePair,
  exchangeAuthCode,
  fetchGoogleUserEmail,
} from './cloud';

const OAUTH_TIMEOUT_MS = 120_000;

function callbackPageHtml(success: boolean, message: string): string {
  const accent = success ? '#1f6f4a' : '#8b1e24';
  const heading = success ? 'Google Drive Connected' : 'Connection Not Completed';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${heading} — Prem Jewellers Billing</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #faf8f5; color: #1f1b18; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
    .card { max-width: 440px; padding: 28px 32px; background: #fff; border: 1px solid #e5ddd4; border-radius: 10px; box-shadow: 0 8px 24px rgba(0,0,0,0.06); }
    h1 { margin: 0 0 10px; font-size: 20px; color: ${accent}; }
    p { margin: 0; line-height: 1.55; color: #4a423b; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${heading}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`;
}

/**
 * Runs the OAuth 2.0 Desktop loopback + PKCE sign-in flow in the user's
 * default browser (Safari/Chrome on macOS, Edge/Chrome on Windows).
 */
export async function connectGoogleDriveOAuth(
  clientId: string,
  clientSecret: string,
): Promise<{ refreshToken: string; accountEmail: string }> {
  if (!clientId.trim() || !clientSecret.trim()) {
    throw new Error('Enter your Google OAuth Client ID and Client Secret first.');
  }

  const pkce = createPkcePair();
  const state = crypto.randomBytes(16).toString('hex');

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      fn();
    };

    const server = http.createServer(async (req, res) => {
      if (!req.url) {
        res.writeHead(400);
        res.end();
        return;
      }

      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404);
        res.end();
        return;
      }

      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');

      if (error) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          callbackPageHtml(
            false,
            'Authorization was cancelled in the browser. You can close this tab and try again in Settings.',
          ),
        );
        finish(() => reject(new Error(`Google sign-in cancelled (${error}).`)));
        return;
      }

      if (!code || returnedState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          callbackPageHtml(
            false,
            'Invalid authorization response. Please return to Prem Jewellers Billing and try again.',
          ),
        );
        finish(() => reject(new Error('Google sign-in returned an invalid state or code.')));
        return;
      }

      try {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        const redirectUri = `http://127.0.0.1:${port}/callback`;

        const tokens = await exchangeAuthCode({
          clientId,
          clientSecret,
          code,
          codeVerifier: pkce.verifier,
          redirectUri,
        });
        const accountEmail = await fetchGoogleUserEmail(tokens.accessToken);

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          callbackPageHtml(
            true,
            `Connected${accountEmail ? ` as ${accountEmail}` : ''}. You can close this browser tab and return to Prem Jewellers Billing.`,
          ),
        );
        finish(() => resolve({ refreshToken: tokens.refreshToken, accountEmail }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackPageHtml(false, msg));
        finish(() => reject(err instanceof Error ? err : new Error(msg)));
      }
    });

    server.on('error', (err) => {
      finish(() => reject(err));
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        finish(() => reject(new Error('Failed to start local OAuth callback listener.')));
        return;
      }

      const redirectUri = `http://127.0.0.1:${address.port}/callback`;
      const authUrl = buildGoogleAuthUrl({
        clientId,
        redirectUri,
        state,
        codeChallenge: pkce.challenge,
      });

      timer = setTimeout(() => {
        finish(() =>
          reject(new Error('Google sign-in timed out. Please try connecting again.')),
        );
      }, OAUTH_TIMEOUT_MS);

      void shell.openExternal(authUrl).catch((err) => {
        finish(() => reject(err));
      });
    });
  });
}
