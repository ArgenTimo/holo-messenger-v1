// AR — этап S3. Пока: AR недоступен → запасной трёхмерный просмотрщик.
import type * as THREE from 'three'
import type { Player } from './player'

export interface ArHandle { end(): void; replace(): void }

export async function arSupported(): Promise<boolean> {
  return false
}

export async function startAr(_renderer: THREE.WebGLRenderer, _player: Player, _overlay: HTMLElement, _onEnd: () => void): Promise<ArHandle | null> {
  return null
}
