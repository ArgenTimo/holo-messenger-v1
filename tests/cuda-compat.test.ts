import { describe, it, expect } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cudaCompatLibDir } from '../src/worker/models'

// The CUDA library from the unpacked package is used only if its version matches the kernel driver:
// after a reboot the kernel will be new — then the system library is needed, not ours.
describe('compatible libcuda', () => {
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
  it('kernel 580.173 and an unpacked 580.173 exists — use it', () => {
    const { root, lib, proc } = setup('580.173.02')
    expect(cudaCompatLibDir(join(root, 'models'), proc)).toBe(lib)
  })
  it('kernel already 580.178 (after reboot) — ours not needed, the system one fits', () => {
    const { root, proc } = setup('580.178.04')
    expect(cudaCompatLibDir(join(root, 'models'), proc)).toBeUndefined()
  })
  it('no driver at all — nothing is substituted', () => {
    const { root } = setup('580.173.02')
    expect(cudaCompatLibDir(join(root, 'models'), '/nonexistent/version')).toBeUndefined()
  })
})
