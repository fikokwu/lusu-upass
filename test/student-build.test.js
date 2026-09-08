/**
 * Tests for the student project split.
 *
 * The student page is its own Apps Script project for one reason: a web app
 * deployed executeAs USER_ACCESSING makes every visitor authorise every scope
 * its project declares. The main project needs Gmail, mail sending, trigger
 * management and outbound HTTP. A student checking a bus pass must be asked
 * for none of them.
 *
 * That guarantee is only as good as the file list, and file lists rot. These
 * tests fail the moment a shared file starts reaching for something the
 * student consent screen would have to grow to cover.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { check, SHARED, FORBIDDEN_SERVICES, code } =
  require('../tools/build-student.js');

const OUT = path.join(__dirname, '..', 'student');
const manifest = JSON.parse(
  fs.readFileSync(path.join(OUT, 'appsscript.json'), 'utf8'));

test('the student project builds with no leaks', () => {
  const { problems } = check();
  assert.deepStrictEqual(problems, [],
    'a shared file reaches for something the student project does not have');
});

test('the student consent screen stays at two scopes', () => {
  // Every scope here is one ten thousand students must grant to see whether a
  // bus pass works. Read-only, because the page only ever reads.
  assert.deepStrictEqual(manifest.oauthScopes.sort(), [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
    'https://www.googleapis.com/auth/userinfo.email'
  ]);
});

test('none of the main project scopes follow the student page', () => {
  const main = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'src', 'appsscript.json'), 'utf8'));
  const leaked = main.oauthScopes.filter(
    (s) => manifest.oauthScopes.includes(s) &&
           !s.endsWith('userinfo.email') && !s.includes('spreadsheets.readonly'));
  assert.deepStrictEqual(leaked, []);

  for (const scope of ['gmail.readonly', 'script.send_mail',
                       'script.external_request', 'script.scriptapp']) {
    assert.ok(!manifest.oauthScopes.some((s) => s.includes(scope)),
      scope + ' must never reach a student consent screen');
  }
});

test('no shared file calls a service the student manifest cannot cover', () => {
  const offenders = [];
  for (const f of SHARED.filter((f) => f.endsWith('.gs'))) {
    const bare = code(fs.readFileSync(
      path.join(__dirname, '..', 'src', f), 'utf8'));
    for (const svc of FORBIDDEN_SERVICES) {
      if (new RegExp('\\b' + svc + '\\s*\\.').test(bare)) offenders.push(f + ' -> ' + svc);
    }
  }
  assert.deepStrictEqual(offenders, []);
});

test('the directory BUILDER is never shipped to students', () => {
  // Reading the directory is the page's job. Building it reads the registrar
  // workbook through Ingest.gs, which would drag the whole ingest — and its
  // scopes — across the split.
  assert.ok(!SHARED.includes('StudentDirectory.gs'));
});

test('the student page is deployed to the domain, not to anyone', () => {
  assert.strictEqual(manifest.webapp.access, 'DOMAIN');
  // USER_DEPLOYING would ask students for nothing at all, and would also break
  // the page: the project is owned from lusu.ca while students sign in from
  // lakeheadu.ca, and Session.getActiveUser() returns empty across domains.
  // That call is the entire identity model — there is no typed-ID fallback.
  assert.strictEqual(manifest.webapp.executeAs, 'USER_ACCESSING');
});
