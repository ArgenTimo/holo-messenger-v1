import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { placeAt } from '../src/client/viewer/placement'

// Решение 3: «Поставили — стоит». От позы хит-теста берётся только точка; никакой ориентации.
describe('S3 размещение', () => {
  it('берёт позицию хит-теста и не берёт его поворот', () => {
    const root = new THREE.Group()
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.02, 2.4, -0.01)) // поверхность «повёрнута» как угодно
    placeAt(root, { position: { x: 0.3, y: -0.7, z: -1.1 }, orientation: { x: q.x, y: q.y, z: q.z, w: q.w } })
    expect(root.position.toArray()).toEqual([0.3, -0.7, -1.1])
    expect(root.quaternion.toArray()).toEqual([0, 0, 0, 1])
  })

  it('повторная постановка («Переставить») тоже без поворота', () => {
    const root = new THREE.Group()
    root.quaternion.setFromEuler(new THREE.Euler(0, 1, 0))
    placeAt(root, { position: { x: 0, y: 0, z: -0.5 }, orientation: { x: 0, y: 0.7071, z: 0, w: 0.7071 } })
    expect(root.quaternion.toArray()).toEqual([0, 0, 0, 1])
  })
})
