// Add or update UI strings in all dictionaries at once (src/client/i18n/locales/*.json).
//   npx tsx scripts/i18n-add.ts strings.json        strings.json: { "key": { "ru": "…", "en": "…", …all languages } }
// Every language must be present (the i18n tests require complete dictionaries). New keys go to the end, existing
// ones are updated in place. A lock folder serializes parallel runs: several sessions may add strings at the same time.
import { readFileSync, writeFileSync, mkdirSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { LOCALES } from '../src/shared/locales'

const DIR = 'src/client/i18n/locales'
const LOCK = join(DIR, '.lock')
const input = JSON.parse(readFileSync(process.argv[2], 'utf8')) as Record<string, Record<string, string>>
const codes = LOCALES.map((l) => l.code)

for (const [key, tr] of Object.entries(input)) {
  const missing = codes.filter((c) => typeof tr[c] !== 'string' || !tr[c])
  if (missing.length) { console.error(`${key}: missing languages ${missing.join(', ')}`); process.exit(1) }
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
for (let i = 0; ; i++) {
  try { mkdirSync(LOCK); break } catch { if (i > 200) { console.error('locales are locked (stale .lock?)'); process.exit(1) } sleep(50) }
}
try {
  for (const c of codes) {
    const path = join(DIR, `${c}.json`)
    const raw = readFileSync(path, 'utf8')
    const dict = JSON.parse(raw) as Record<string, string>
    for (const [key, tr] of Object.entries(input)) dict[key] = tr[c]
    writeFileSync(path, JSON.stringify(dict, null, 2) + (raw.endsWith('\n') ? '\n' : ''))
  }
  console.log(`added/updated ${Object.keys(input).length} keys in ${codes.length} languages`)
} finally { rmdirSync(LOCK) }
