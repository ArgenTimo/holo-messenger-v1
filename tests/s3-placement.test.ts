import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { placeAt, placeInFront } from '../src/client/viewer/placement'

const front = (root: THREE.Object3D) => new THREE.Vector3(0, 0, 1).applyQuaternion(root.quaternion)

// Ставим — и в этот момент разворачиваем лицом к телефону (только вокруг вертикали). Дальше не поворачивается (C1).
describe('S3 размещение', () => {
  it('берёт точку хит-теста, а не его поворот', () => {
    const root = new THREE.Group()
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.02, 2.4, -0.01)) // поверхность «повёрнута» как угодно
    placeAt(root, { position: { x: 0.3, y: -0.7, z: -1.1 }, orientation: { x: q.x, y: q.y, z: q.z, w: q.w } }, new THREE.Vector3(0.3, 0, 0))
    expect(root.position.toArray()).toEqual([0.3, -0.7, -1.1])
  })

  for (const [name, viewer] of [['спереди', [0, 0.2, 1]], ['сбоку', [2, 1.4, -1.1]], ['сзади-слева', [-1, 0.5, -3]]] as const) {
    it(`лицом к телефону: телефон ${name}`, () => {
      const root = new THREE.Group()
      placeAt(root, { position: { x: 0, y: -0.7, z: -1.1 } }, new THREE.Vector3(...viewer))
      const want = new THREE.Vector3(viewer[0] - 0, 0, viewer[2] + 1.1).normalize()
      const got = front(root)
      expect(got.y).toBeCloseTo(0, 6) // только вокруг вертикали — не заваливается к телефону
      expect(got.dot(want)).toBeCloseTo(1, 6)
    })
  }

  it('«Переставить» снова разворачивает к телефону — с новой точки', () => {
    const root = new THREE.Group()
    placeAt(root, { position: { x: 0, y: 0, z: -1 } }, new THREE.Vector3(0, 0, 0))
    placeAt(root, { position: { x: 1, y: 0, z: 0 } }, new THREE.Vector3(0, 0, 0))
    expect(front(root).dot(new THREE.Vector3(-1, 0, 0))).toBeCloseTo(1, 6)
  })

  it('без поверхности — перед телефоном, ниже глаз, лицом к нему', () => {
    const root = new THREE.Group()
    const cam = new THREE.PerspectiveCamera()
    cam.position.set(0.5, 1.5, 2)
    cam.rotation.set(-0.4, 0.8, 0) // смотрит вниз-влево
    cam.updateMatrixWorld()
    placeInFront(root, cam)
    const dx = root.position.x - 0.5, dz = root.position.z - 2
    expect(Math.hypot(dx, dz)).toBeCloseTo(1, 2) // метр вперёд по горизонтали
    expect(root.position.y).toBeLessThan(1.5)
    expect(front(root).dot(new THREE.Vector3(-dx, 0, -dz).normalize())).toBeCloseTo(1, 6)
  })
})
