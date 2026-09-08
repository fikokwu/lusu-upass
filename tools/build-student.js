#!/usr/bin/env node
/**
 * Assemble the student-facing Apps Script project from src/.
 *
 * The student page is deployed as its OWN Apps Script project, because a web
 * app deployed executeAs USER_ACCESSING makes every visitor authorise every
 * scope its project declares. The main project legitimately needs Gmail, mail
 * sending, trigger management and outbound HTTP; a student checking a bus pass
 * must be asked for none of them.
 *
 * Copying rather than sharing is forced by the platform: an Apps Script LIBRARY
 * makes the CONSUMER authorise the library's scopes, so linking to the main
 * project would reintroduce exactly the consent screen this avoids.
 *
 * So the files are copied, and the copy is checked. Drift is caught here, at
 * build time, rather than in front of ten thousand students.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'student');

/**
 * What the student page needs, and nothing more.
 *
 * StudentDirectory.gs is deliberately absent: BUILDING the directory reads the
 * registrar workbook through Ingest.gs, while the page only READS the tab that
 * build produces. The main project builds it; this one consumes it.
 */
const SHARED = [
  'Util.gs',
  'Config.gs',
  'Sheets.gs',
  'Activation.gs',
  'StudentApp.gs',
  'StudentPage.html',
  'Logo.html'
];

/** Files authored for this project. Never overwritten by a build. */
const OWN = ['appsscript.json', 'WebApp.gs'];

/**
 * Services whose scope the student manifest does not declare, and must not.
 * Presence of any of these in a copied file means the split has sprung a leak.
 */
const FORBIDDEN_SERVICES = [
  'GmailApp', 'MailApp', 'UrlFetchApp', 'ScriptApp', 'DriveApp',
  'CalendarApp', 'DocumentApp', 'SlidesApp', 'FormApp'
];

function topLevelNames(source) {
  const names = new Set();
  for (const m of source.matchAll(/^function\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of source.matchAll(/^var\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  return names;
}

/** Strip comments and string literals so mentions in prose are not calls. */
function code(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function check() {
  const problems = [];
  const copied = new Map();

  // Everything defined anywhere in the main project, and where.
  const owner = new Map();
  for (const f of fs.readdirSync(SRC).filter((f) => f.endsWith('.gs'))) {
    for (const n of topLevelNames(fs.readFileSync(path.join(SRC, f), 'utf8'))) {
      owner.set(n, f);
    }
  }

  for (const f of SHARED) {
    const from = path.join(SRC, f);
    if (!fs.existsSync(from)) { problems.push(`missing source file: src/${f}`); continue; }
    copied.set(f, fs.readFileSync(from, 'utf8'));
  }

  const available = new Set();
  for (const [f, s] of copied) if (f.endsWith('.gs')) {
    for (const n of topLevelNames(s)) available.add(n);
  }
  for (const f of OWN) {
    const p = path.join(OUT, f);
    if (f.endsWith('.gs') && fs.existsSync(p)) {
      for (const n of topLevelNames(fs.readFileSync(p, 'utf8'))) available.add(n);
    }
  }

  for (const [f, s] of copied) {
    const bare = code(s);

    for (const svc of FORBIDDEN_SERVICES) {
      if (new RegExp('\\b' + svc + '\\s*\\.').test(bare)) {
        problems.push(
          `${f} calls ${svc}, whose scope the student manifest does not declare. ` +
          `Move that code to a file the student project does not copy.`);
      }
    }

    // A call to something this project defines elsewhere would throw at runtime,
    // in front of a student, with a message nobody can act on.
    for (const m of bare.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
      const n = m[1];
      if (owner.has(n) && !available.has(n)) {
        problems.push(`${f} calls ${n}(), defined in src/${owner.get(n)}, which is not copied.`);
      }
    }
  }

  return { problems: problems, copied: copied };
}

function build() {
  const { problems, copied } = check();

  if (problems.length) {
    console.error('Student build FAILED:\n' + problems.map((p) => '  - ' + p).join('\n'));
    process.exit(1);
  }

  for (const [f, s] of copied) {
    fs.writeFileSync(path.join(OUT, f),
      f.endsWith('.gs')
        ? `// GENERATED from src/${f} by tools/build-student.js — do not edit here.\n${s}`
        : s);
  }

  console.log(`Student project built: ${copied.size} shared file(s) + ${OWN.length} own.`);
  console.log('  cd student && clasp push');
}

module.exports = { SHARED, OWN, FORBIDDEN_SERVICES, topLevelNames, code, check, SRC, OUT };
if (require.main === module) build();
