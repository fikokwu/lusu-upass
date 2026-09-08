/**
 * Tests for the OAuth manifest.
 *
 * appsscript.json declares scopes EXPLICITLY rather than letting Apps Script
 * infer them, which is what narrows Gmail to gmail.readonly instead of the full
 * https://mail.google.com/ that inference picks. The cost of declaring them is
 * that a service used by code with no matching scope does not fail at push, or
 * at authorisation, or anywhere a test would normally look — it fails at the
 * moment that line of code first executes.
 *
 * UrlFetchApp went a whole project without its scope because DRY_RUN meant
 * sendExport() never reached the network. It surfaced on the first real send,
 * against production, with the file already built.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src');
const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'appsscript.json'), 'utf8'));

/** Apps Script services that require a scope, and the scope each one needs. */
const SERVICE_SCOPES = [
  ['UrlFetchApp',     'https://www.googleapis.com/auth/script.external_request'],
  ['SpreadsheetApp',  'https://www.googleapis.com/auth/spreadsheets'],
  ['GmailApp',        'https://www.googleapis.com/auth/gmail.readonly'],
  ['MailApp',         'https://www.googleapis.com/auth/script.send_mail'],
  ['ScriptApp',       'https://www.googleapis.com/auth/script.scriptapp'],
  ['DriveApp',        'https://www.googleapis.com/auth/drive']
];

const sources = fs.readdirSync(SRC)
  .filter((f) => f.endsWith('.gs'))
  .map((f) => fs.readFileSync(path.join(SRC, f), 'utf8'))
  .join('\n');

test('every Apps Script service the code calls has its scope declared', () => {
  const missing = SERVICE_SCOPES
    .filter(([service]) => new RegExp('\\b' + service + '\\s*\\.').test(sources))
    .filter(([, scope]) => manifest.oauthScopes.indexOf(scope) === -1)
    .map(([service, scope]) => service + ' needs ' + scope);

  assert.deepStrictEqual(missing, [],
    'a used service with no declared scope throws only when that line first runs');
});

test('Drive stays off the consent screen', () => {
  // Every scope declared here is one every web-app user must grant, and the
  // web app is deployed executeAs: USER_ACCESSING. LastExportFile is a tab
  // rather than a Drive file precisely so this scope is never needed.
  assert.ok(!/\bDriveApp\s*\./.test(sources), 'DriveApp would drag in the Drive scope');
  assert.strictEqual(
    manifest.oauthScopes.indexOf('https://www.googleapis.com/auth/drive'), -1);
});

test('Gmail is read-only, never full access', () => {
  // Apps Script infers https://mail.google.com/ — full mailbox control — unless
  // the manifest says otherwise. The feed only ever reads.
  assert.ok(manifest.oauthScopes.includes('https://www.googleapis.com/auth/gmail.readonly'));
  assert.ok(!manifest.oauthScopes.includes('https://mail.google.com/'));
});
