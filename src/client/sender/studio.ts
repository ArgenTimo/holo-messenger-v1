// Студия эффектов — этап S4. Пока: превью записанного кружка как есть, эффект по умолчанию.
import { DEFAULT_EFFECT, NEUTRAL_KNOBS, type EffectId, type StudioKnobs } from '../../shared/effects'

export interface Studio {
  setSource(blob: Blob, mirror: boolean): void
  pause(): void
}

export function setupStudio(preview: HTMLElement, _effects: HTMLElement, _knobs: HTMLElement, onChange: (id: EffectId, knobs: StudioKnobs) => void): Studio {
  const video = document.createElement('video')
  video.playsInline = true
  video.loop = true
  preview.append(video)
  onChange(DEFAULT_EFFECT, { ...NEUTRAL_KNOBS })
  return {
    setSource(blob, mirror) { video.src = URL.createObjectURL(blob); video.style.transform = mirror ? 'scaleX(-1)' : ''; void video.play().catch(() => {}) },
    pause() { video.pause() },
  }
}
