// Check C2: move the plane by half a stripe period and see whether the stripes stayed in place on screen.
import * as THREE from 'three'
import { PRESETS } from '../../shared/effects'
import { createHologramMaterial, setEffect } from './hologram-material'
import { renderStill, STILL_H, STILL_W } from './still'

export function scanlineProbe() {
  const renderer = new THREE.WebGLRenderer({ canvas: document.createElement('canvas'), alpha: true })
  // white atlas: COLOR and ALPHA white, DEPTH gray
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 255, 128, 128, 128, 255]), 3, 1)
  tex.magFilter = tex.minFilter = THREE.NearestFilter
  tex.needsUpdate = true
  const material = createHologramMaterial(tex, 'atlas', 'flat')
  const density = 60
  setEffect(material, { id: 'clean', params: { ...PRESETS.clean, scanline_density: density, scanline_speed: 0, scanline_strength: 1, rim: 0, noise: 0, flicker: 0, glitch_rate: 0, opacity: 1, tint: [1, 1, 1] } })
  const h = 0.42
  const a = renderStill(renderer, material, h, 0)
  const b = renderStill(renderer, material, h, 0, 0.5 / density)
  const x = Math.floor(STILL_W / 2)
  const rows: [number, number][] = []
  for (let y = Math.floor(STILL_H * 0.25); y < Math.floor(STILL_H * 0.75); y++) {
    const i = (y * STILL_W + x) * 4
    rows.push([a[i], b[i]])
  }
  const va = rows.map((r) => r[0])
  const contrast = Math.max(...va) - Math.min(...va)
  const shiftedDiff = rows.reduce((s, [p, q]) => s + Math.abs(p - q), 0) / rows.length
  renderer.dispose()
  return { contrast, shiftedDiff }
}
