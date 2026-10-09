import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cudaCompatLibDir } from '../src/worker/models'

// Библиотека CUDA из распакованного пакета подставляется, только если её версия совпадает с драйвером в ядре:
// после перезагрузки ядро будет новым — тогда нужна системная библиотека, а не наша.
describe('совместимая libcuda', () => {
  const setup = (kernel: string) => {
    mkdirSync('tests/.tmp', { recursive: true })
    const root = mkdtempSync('tests/.tmp/cuda-')
    const lib = join(root, 'models/nvidia-580.173/usr/lib/x86_64-linux-gnu')
    mkdirSync(lib, { recursive: true })
    writeFileSync(join(lib, 'libcuda.so.580.173.02'), '')
    const proc = join(root, 'version')
    writeFileSync(proc, `NVRM version: NVIDIA UNIX x86_64 Kernel Module  ${kernel}  Tue Jun 23 08:38:17 UTC 2026\n`)
    return { root, lib, proc }
  }
  it('ядро 580.173 и есть распакованная 580.173 — берём её', () => {
    const { root, lib, proc } = setup('580.173.02')
    expect(cudaCompatLibDir(join(root, 'models'), proc)).toBe(lib)
  })
  it('ядро уже 580.178 (после перезагрузки) — своя не нужна, системная подходит', () => {
    const { root, proc } = setup('580.178.04')
    expect(cudaCompatLibDir(join(root, 'models'), proc)).toBeUndefined()
  })
  it('драйвера нет вовсе — ничего не подставляем', () => {
    const { root } = setup('580.173.02')
    expect(cudaCompatLibDir(join(root, 'models'), '/nonexistent/version')).toBeUndefined()
  })
})
