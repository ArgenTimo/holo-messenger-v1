import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { placeAt, placeInFront } from '../src/client/viewer/placement'

const front = (root: THREE.Object3D) => new THREE.Vector3(0, 0, 1).applyQuaternion(root.quaternion)

// Place it — and at that moment turn it to face the phone (around the vertical only). It does not turn after that (C1).
describe('S3 placement', () => {
  it('takes the hit-test point, not its rotation', () => {
    const root = new THREE.Group()
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.02, 2.4, -0.01)) // the surface is "rotated" any which way
    placeAt(root, { position: { x: 0.3, y: -0.7, z: -1.1 }, orientation: { x: q.x, y: q.y, z: q.z, w: q.w } }, new THREE.Vector3(0.3, 0, 0))
    expect(root.position.toArray()).toEqual([0.3, -0.7, -1.1])
  })

  for (const [name, viewer] of [['in front', [0, 0.2, 1]], ['to the side', [2, 1.4, -1.1]], ['behind-left', [-1, 0.5, -3]]] as const) {
    it(`faces the phone: phone ${name}`, () => {
      const root = new THREE.Group()
      placeAt(root, { position: { x: 0, y: -0.7, z: -1.1 } }, new THREE.Vector3(...viewer))
      const want = new THREE.Vector3(viewer[0] - 0, 0, viewer[2] + 1.1).normalize()
      const got = front(root)
      expect(got.y).toBeCloseTo(0, 6) // around the vertical only — does not tilt toward the phone
      expect(got.dot(want)).toBeCloseTo(1, 6)
    })
  }

  it('"Move" turns it to the phone again — from the new point', () => {
    const root = new THREE.Group()
    placeAt(root, { position: { x: 0, y: 0, z: -1 } }, new THREE.Vector3(0, 0, 0))
    placeAt(root, { position: { x: 1, y: 0, z: 0 } }, new THREE.Vector3(0, 0, 0))
    expect(front(root).dot(new THREE.Vector3(-1, 0, 0))).toBeCloseTo(1, 6)
  })

  it('without a surface — in front of the phone, below eye level, facing it', () => {
    const root = new THREE.Group()
    const cam = new THREE.PerspectiveCamera()
    cam.position.set(0.5, 1.5, 2)
    cam.rotation.set(-0.4, 0.8, 0) // looks down-left
    cam.updateMatrixWorld()
    placeInFront(root, cam)
    const dx = root.position.x - 0.5, dz = root.position.z - 2
    expect(Math.hypot(dx, dz)).toBeCloseTo(1, 2) // a metre forward horizontally
    expect(root.position.y).toBeLessThan(1.5)
    expect(front(root).dot(new THREE.Vector3(-dx, 0, -dz).normalize())).toBeCloseTo(1, 6)
  })
})
