/**
 * pim-upload — hands the allowlist to Thunder Bay Transit over SFTP.
 *
 * This is the last hop. Whatever this service writes becomes the allowlist at
 * the next PIM pull, and any badge missing from it is deactivated within about
 * three hours. Apps Script cannot speak SFTP at all (it has only UrlFetchApp),
 * which is why this exists as a separate Cloud Run service.
 *
 * We connect OUT to Transit, so there is no server to run here — just a client,
 * a pinned host key, and credentials in Secret Manager.
 *
 * The service refuses more than it accepts, on purpose:
 *   - an empty or suspiciously small file is rejected before it can deactivate
 *     the student body
 *   - the SHA-256 must match what the caller computed, so a body truncated in
 *     transit is caught rather than uploaded
 *   - the remote host key must match the pinned fingerprint, so a redirected
 *     DNS record cannot collect student credentials
 *   - the upload goes to a temporary name and is renamed into place, so PIM
 *     never pulls a half-written file
 */

import crypto from 'node:crypto';
import http from 'node:http';
import SftpClient from 'ssh2-sftp-client';
import { SecretManagerServiceClient } from '@google-cloud/secret-manager';

const {
  PORT = '8080',
  PIM_HOST,
  PIM_PORT = '22',
  PIM_USER,
  PIM_REMOTE_DIR = '.',
  PIM_HOST_KEY_SHA256,        // base64 SHA-256 of the server's public host key
  PIM_KEY_SECRET,             // Secret Manager resource holding the private key
  MIN_TOKENS = '100',         // floor below which we refuse to upload
  DRY_RUN = 'false'
} = process.env;

const secrets = new SecretManagerServiceClient();

function required(name, value) {
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

async function loadPrivateKey() {
  const name = required('PIM_KEY_SECRET', PIM_KEY_SECRET);
  const [version] = await secrets.accessSecretVersion({ name });
  return version.payload.data.toString('utf8');
}

/**
 * Verify the server is who it claims to be.
 *
 * Without this the client trusts whatever answers on port 22, so a hijacked DNS
 * record or a swapped IP would receive ten thousand student credentials and we
 * would see a successful upload. The fingerprint is pinned in configuration and
 * changes only when Transit tells us it has.
 */
function hostVerifier(key) {
  const expected = required('PIM_HOST_KEY_SHA256', PIM_HOST_KEY_SHA256);
  const actual = crypto.createHash('sha256').update(key).digest('base64');
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    console.error(`host key mismatch: expected ${expected}, got ${actual}`);
  }
  return ok;
}

async function upload({ filename, content }) {
  const sftp = new SftpClient();
  const remote = `${PIM_REMOTE_DIR.replace(/\/$/, '')}/${filename}`;
  // Upload to a temporary name and rename into place. PIM pulls on a schedule
  // with no coordination with us, so writing directly to the live name means a
  // pull landing mid-transfer reads a truncated allowlist.
  const staging = `${remote}.part`;

  await sftp.connect({
    host: required('PIM_HOST', PIM_HOST),
    port: Number(PIM_PORT),
    username: required('PIM_USER', PIM_USER),
    privateKey: await loadPrivateKey(),
    hostVerifier,
    readyTimeout: 30000
  });

  try {
    await sftp.put(Buffer.from(content, 'utf8'), staging);
    // Some servers refuse a rename onto an existing path.
    if (await sftp.exists(remote)) await sftp.delete(remote);
    await sftp.rename(staging, remote);
    const stat = await sftp.stat(remote);
    return { remote, bytes: stat.size };
  } finally {
    await sftp.end().catch(() => {});
  }
}

const server = http.createServer(async (req, res) => {
  const send = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'GET' && req.url === '/healthz') return send(200, { ok: true });
  if (req.method !== 'POST') return send(405, { error: 'POST only' });

  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const { filename, content, sha256 } = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (!filename || typeof content !== 'string') {
      return send(400, { error: 'filename and content are required' });
    }

    // The caller sends the digest it computed. A body truncated by a proxy or a
    // retry would otherwise upload cleanly and deactivate whoever fell off the
    // end of the file.
    const actual = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    if (sha256 && sha256 !== actual) {
      return send(400, { error: 'sha256 mismatch — refusing to upload a body that changed in transit', expected: sha256, actual });
    }

    // The floor. An empty or tiny file is a valid allowlist containing almost
    // nobody, and Transit would act on it within hours. The circuit breaker in
    // Export.gs is the primary guard; this is the one that does not depend on
    // the spreadsheet being right.
    const lines = content.split('\n').filter((l) => l.trim() !== '');
    if (lines.length < Number(MIN_TOKENS)) {
      return send(422, {
        error: `refusing to upload ${lines.length} credentials, below the floor of ${MIN_TOKENS}`,
        hint: 'This would deactivate most of the student body. Fix upstream or lower MIN_TOKENS deliberately.'
      });
    }

    if (DRY_RUN === 'true') {
      console.log(`DRY_RUN: would upload ${lines.length} credentials as ${filename}`);
      return send(200, { dryRun: true, credentials: lines.length, sha256: actual });
    }

    const result = await upload({ filename, content });
    console.log(`uploaded ${lines.length} credentials to ${result.remote} (${result.bytes} bytes)`);
    return send(200, { ok: true, credentials: lines.length, sha256: actual, ...result });
  } catch (err) {
    console.error(err);
    return send(500, { error: String(err.message || err) });
  }
});

server.listen(Number(PORT), () => console.log(`pim-upload listening on ${PORT}`));
