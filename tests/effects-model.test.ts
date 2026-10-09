import { describe, it, expect } from 'vitest'
import ru from '../src/client/i18n/locales/ru.json'
import { EFFECT_IDS, PRESETS, EFFECT_STAGE, validateEffectParams, effectParam, applyKnobs, NEUTRAL_KNOBS } from '../src/shared/effects'
import { parseManifest } from '../src/shared/manifest'

describe('эффекты: перенос из holo-effects', () => {
  it('14 эффектов: наши 6 и 8 из студии эффектов, у каждого подпись и сцена появления', () => {
    expect(EFFECT_IDS).toEqual(['hologram_classic', 'hologram_warm', 'demon', 'ghost', 'vhs', 'clean', 'smolder', 'burn', 'ash', 'ice', 'electric', 'gold', 'digital', 'holo_rain'])
    for (const id of EFFECT_IDS) { expect((ru as Record<string, string>)[`effect.${id}`], id).toBeTruthy(); expect(EFFECT_STAGE[id], id).toBeTruthy() }
    expect(EFFECT_STAGE.hologram_classic).toBe('coin')
    expect(EFFECT_STAGE.demon).toBe('pentagram')
    expect(EFFECT_STAGE.burn).toBe('pentagram')
    expect(EFFECT_STAGE.ice).toBe('frost')
  })

  it('все пресеты проходят проверку', () => {
    for (const id of EFFECT_IDS) expect(validateEffectParams(PRESETS[id]), id).toEqual([])
    for (const id of EFFECT_IDS) expect(validateEffectParams(applyKnobs(id, NEUTRAL_KNOBS)), id).toEqual([])
  })

  it('старое сообщение (без новых параметров) по-прежнему открывается; новые параметры — 0', () => {
    const old = {
      tint: [0.35, 0.78, 1.0], opacity: 0.82, scanline_density: 140, scanline_speed: 0.6, scanline_strength: 0.35,
      flicker: 0.12, glitch_rate: 0.04, rim: 0.8, audio_artifact: 0.15, chroma_shift: 0, noise: 0.05, sparks: 0,
    }
    expect(validateEffectParams(old)).toEqual([])
    expect(effectParam(old as any, 'char')).toBe(0)
    expect(effectParam(old as any, 'frost')).toBe(0)
    const m = parseManifest({
      version: 1, id: 'm_old', mode: 'flat', duration_ms: 6000,
      atlas: { url: 'atlas.mp4', tile_width: 512, tile_height: 910, layout: 'color|alpha|depth', fps: 30 },
      geometry: { grid_w: 128, grid_h: 228, near_m: 0.45, far_m: 1.3, world_height_m: 0.42, depth_scale: 0.35 },
      effect: { id: 'hologram_classic', params: old },
      projector: { style: 'coin', radius_m: 0.06, spin_rpm: 1.5, cone_opacity: 0.18 },
      audio: { ref_distance_m: 0.5, rolloff: 1.4, max_distance_m: 6 }, playback: { loop: false, autostart: false },
    })
    expect(m.effect.id).toBe('hologram_classic')
  })

  it('новые параметры проверяются: вне диапазона и неизвестные — ошибка', () => {
    expect(validateEffectParams({ ...PRESETS.smolder, char: 7 }).join()).toMatch(/char/)
    expect(validateEffectParams({ ...PRESETS.smolder, p1_look: 99 }).join()).toMatch(/p1_look/)
    expect(validateEffectParams({ ...PRESETS.smolder, bogus: 1 }).join()).toMatch(/bogus/)
  })
})
