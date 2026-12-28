import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'coverage', 'public/assets']);
const SKIP_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svg',
  '.woff', '.woff2', '.pdf', '.mp4', '.zip', '.lock',
]);

const PATTERNS = [
  { name: 'TELEGRAM_BOT_TOKEN', re: /\b\d{6,12}:[A-Za-z0-9_-]{30,50}\b/g },
  { name: 'GOOGLE_GEMINI_API_KEY', re: /\bAIza[0-9A-Za-z_-]{20,50}\b/g },
  { name: 'SUPABASE_SECRET_KEY', re: /\bsb_secret_[A-Za-z0-9_-]{12,}\b/g },
  { name: 'PRIVATE_KEY_HEADER', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: 'POSTGRES_CONN_WITH_PASSWORD', re: /postgres(?:ql)?:\/\/[^\s"'`]+:(?!\[password\])[^\s"'`@]+@[^\s"'`]+/gi },
  { name: 'GITHUB_TOKEN', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: 'AWS_ACCESS_KEY', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'OPENAI_STYLE_KEY', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
];

// Known deliberately synthetic unit-test fixture lines allowed solely inside tests/
const ALLOWLIST_FILES = new Set([
  'tests/secret-redaction-audit.test.ts',
  'tests/security-remediation.test.ts',
  'tests/gemini-key-verification.test.ts',
  'tests/gemini-reintegration-budget.test.ts',
  'src/lib/gemini-audit-test-suite.ts',
  'src/lib/watcher-diagnostic-test-suite.ts',
]);

const allowTests = process.argv.includes('--allow-test-fixtures');
const findings = [];

function checkJwtServiceRole(text, file, lineNo) {
  const matches = text.match(/eyJ[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+/g) || [];
  for (const tok of matches) {
    try {
      const payload = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));
      if (payload.role === 'service_role') {
        if (allowTests && ALLOWLIST_FILES.has(file)) continue;
        findings.push({ file, line: lineNo, type: 'SUPABASE_SERVICE_ROLE_JWT' });
      }
    } catch {
      // Ignore non-JSON segments
    }
  }
}

function scanDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(process.cwd(), full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || SKIP_DIRS.has(rel)) continue;
      scanDir(full);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (SKIP_EXT.has(ext) || entry.name === 'package-lock.json' || rel === 'scripts/secret-scan.mjs') continue;

    let content;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      checkJwtServiceRole(line, rel, i + 1);
      for (const pattern of PATTERNS) {
        pattern.re.lastIndex = 0;
        if (pattern.re.test(line)) {
          if (allowTests && ALLOWLIST_FILES.has(rel)) continue;
          findings.push({ file: rel, line: i + 1, type: pattern.name });
        }
      }
    }
  }
}

scanDir(process.cwd());

if (findings.length > 0) {
  console.error(`Secret scan found ${findings.length} potential credential pattern(s) (values suppressed):`);
  for (const f of findings) {
    console.error(`  - ${f.file}:${f.line} [${f.type}]`);
  }
  process.exit(1);
}

console.log('Secret scan passed: 0 credential patterns detected.');
