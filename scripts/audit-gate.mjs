#!/usr/bin/env node

// Gate wrapper around `npm audit` for advisories with no upstream fix. npm has
// no built-in ignore list, so a single unpatchable advisory (e.g. one flagged
// `*` vulnerable with no fixed version published) turns the audit gate red for
// every branch until upstream ships — with no way for an override to clear it.
//
// Reads `npm audit --json` output on stdin and exits non-zero when any
// high/critical finding traces to an advisory that is NOT explicitly
// allowlisted below. Allowlist entries must carry a reason and a removal
// condition; drop entries as soon as upstream publishes the fix.
//
// Usage: npm audit --omit=dev --json | node scripts/audit-gate.mjs

// Shared fields for the entries #991 removes. See the TODO in ALLOWLIST.
const UNTIL_991 = {
  reason: 'fixed releases are inside the 14-day release-age gate; #991 installs them',
  added: '2026-12-07',
  expires: '2026-12-15',
}

// Advisory -> why it is tolerated and when to remove the entry. An optional
// `expires` (YYYY-MM-DD, UTC) makes an entry stop applying after that day.
const ALLOWLIST = {
  // node-forge RSA PKCS#1 v1.5 signature verification accepts extra nested
  // DigestAlgorithm elements. Vulnerable range is `*` (last_affected 1.4.0 =
  // npm latest) — no patched release exists to override to. Reaches the tree
  // via expo → @expo/cli → @expo/code-signing-certificates (build/OTA signing
  // tooling); app.config.ts enables no code-signing verification, so the
  // vulnerable path is not exercised at app runtime. Remove when node-forge
  // publishes a fixed version.
  'GHSA-86w9-cpqp-85rv': {
    package: 'node-forge',
    reason: 'no patched release exists; build-time only path',
    added: '2026-10-02',
  },
  // braces <=3.0.3 — stack-exhaustion DoS via deeply nested patterns
  // (micromatch/glob consumers). No patched release exists (advisory range
  // caps at 3.0.3 = latest). Reached via dev/build tooling chains only; no
  // untrusted pattern input is expanded at app runtime. Remove when a fixed
  // braces release publishes (watch upstream micromatch/braces).
  'GHSA-vfj7-8cjw-p6xm': {
    package: 'braces',
    reason:
      'no patched release exists; dev/build toolchain path only, no untrusted patterns at runtime',
    added: '2026-10-03',
  },
  // zod <4.6.6 — memory exhaustion on oversized constrained collections.
  // The app's own zod (shared/*.ts) is a direct dependency pinned >=4.6.7.
  // The remaining hit is expo → @expo/cli, which pins zod ^3.25.76 and only
  // runs at build/export time on schemas it ships itself; no untrusted input
  // reaches it at app runtime. Remove when @expo/cli depends on zod >=4.6.6.
  'GHSA-mrhx-c7xc-m3w5': {
    package: 'zod',
    reason: '@expo/cli pins zod ^3.25.76; build-time CLI path only',
    added: '2026-10-25',
    // Only expo's nested copy; a vulnerable runtime zod anywhere else still fails.
    nodePrefixes: ['node_modules/expo/node_modules/'],
  },
  // TODO(2026-12-15): remove when #991 merges.
  // Time-boxed, owner-authorized (2026-12-07): cross-spawn, websocket-driver
  // and ws advisories already present in main's lockfiles. The fixed releases
  // (cross-spawn 7.1.2, websocket-driver 0.8.3, ws 8.23.1/7.5.14) are younger
  // than the 14-day release-age gate until 2026-12-15T19:39Z, so no compliant
  // fix can be installed yet. #991 installs them and deletes these entries.
  // `expires` is enforced below: after 2026-12-15 (UTC) they stop applying.
  'GHSA-ghv9-86vm-4v8m': { package: 'cross-spawn', ...UNTIL_991 },
  'GHSA-m6qr-m48x-3xhh': { package: 'cross-spawn', ...UNTIL_991 },
  'GHSA-w3gc-668g-rf8f': { package: 'cross-spawn', ...UNTIL_991 },
  'GHSA-c4gv-fww2-jp3r': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-v36f-rjg3-3v46': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-9g4r-f5gq-qjrr': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-7487-9gcw-9w8w': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-v674-7268-hvqh': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-j7r2-xppq-m353': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-mxfr-rg9v-vp3c': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-pgmr-8h6h-x8vv': { package: 'websocket-driver', ...UNTIL_991 },
  'GHSA-37g9-w4hg-h9qr': { package: 'ws', ...UNTIL_991 },
}

// An entry with `expires` applies through the end of that UTC day.
function isExpired(entry, now = Date.now()) {
  if (!entry.expires) return false
  const end = Date.parse(`${entry.expires}T23:59:59.999Z`)
  // Fail closed: an unreadable date counts as expired.
  return Number.isNaN(end) || now > end
}

// An entry with `nodePrefixes` applies only when every vulnerable install path matches one.
function inScope(entry, vuln) {
  if (!entry.nodePrefixes) return true
  const nodes = vuln.nodes ?? []
  return nodes.length > 0 && nodes.every((n) => entry.nodePrefixes.some((p) => n.startsWith(p)))
}

const GITHUB_ADVISORY_URL = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => (data += chunk))
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', reject)
  })
}

const raw = await readStdin()
let report
try {
  report = JSON.parse(raw)
} catch {
  console.error('audit-gate: could not parse npm audit output — failing closed')
  process.exit(1)
}

// npm audit can exit non-zero with a parseable error payload (registry or
// network failure) that carries no vulnerability data at all. Treating a
// missing key as "no findings" would let a broken audit pass the gate.
const vulnerabilities = report.vulnerabilities
if (!vulnerabilities || typeof vulnerabilities !== 'object') {
  console.error('audit-gate: npm audit produced no vulnerability data — failing closed')
  process.exit(1)
}
const offenders = new Map()
const tolerated = new Set()

for (const [name, vuln] of Object.entries(vulnerabilities)) {
  const severity = vuln.severity
  if (severity !== 'high' && severity !== 'critical') continue
  for (const via of vuln.via ?? []) {
    if (typeof via === 'string') continue // "depends on vulnerable <pkg>" edge
    const id = (via.url?.match(GITHUB_ADVISORY_URL) ?? [])[0]
    if (!id) {
      offenders.set(id ?? via.title ?? name, { name, title: via.title })
      continue
    }
    if (ALLOWLIST[id] && !isExpired(ALLOWLIST[id]) && inScope(ALLOWLIST[id], vuln))
      tolerated.add(id)
    else offenders.set(id, { name, title: via.title })
  }
}

for (const [id, entry] of Object.entries(ALLOWLIST)) {
  if (isExpired(entry)) {
    console.warn(
      `audit-gate: allowlist entry ${id} (${entry.package}) EXPIRED ${entry.expires} — not applied`,
    )
  } else if (tolerated.has(id)) {
    console.warn(`audit-gate: tolerated ${id} (${entry.package}) — ${entry.reason}`)
  } else {
    console.warn(`audit-gate: allowlist entry ${id} (${entry.package}) not hit by this audit`)
  }
}

if (offenders.size > 0) {
  console.error(`audit-gate: ${offenders.size} unallowlisted high/critical advisory(ies):`)
  for (const [id, { name, title }] of offenders) {
    console.error(`  - ${id} (${name}): ${title}`)
  }
  process.exit(1)
}

console.error('audit-gate: no unallowlisted high/critical advisories')
