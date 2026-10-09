#!/usr/bin/env python3
"""Красный прогон намеренной поломкой (docs/11, «как сломать»): подменяет строку, гоняет тест, возвращает файл.
   python3 scripts/dev/break.py <файл> <было> <стало> <шаблон -t> <файл теста>"""
import sys, shutil, subprocess
f, old, new, pat, test = sys.argv[1:6]
bak = f + '.bak-break'
shutil.copy(f, bak)
s = open(f).read()
assert old in s, ('нет строки', old)
open(f, 'w').write(s.replace(old, new, 1))
try:
    cfg = ['--config', 'vitest.e2e.config.ts'] if '/e2e/' in test else []
    r = subprocess.run(['npx', 'vitest', 'run', *cfg, test, '-t', pat], capture_output=True, text=True)
    for line in (r.stdout + r.stderr).splitlines():
        if any(k in line for k in ('Tests ', 'AssertionError', 'TimeoutError')):
            print('   ', line.strip()[:220])
finally:
    shutil.move(bak, f)
