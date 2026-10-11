// Placement. Only the point is taken from the hit-test pose. At placement the hologram turns
// to face the phone — only around the vertical axis, no tilt. After that it stays put and does not turn after the viewer
// (decision 3 as refined by the owner on 2026-10-09: orientation is computed once, at placement).
import * as THREE from 'three'

export interface PoseLike {
  position: { x: number; y: number; z: number }
  orientation?: { x: number; y: number; z: number; w: number }
}

const UP = new THREE.Vector3(0, 1, 0)

/** Place at the point and turn the front side (+Z) toward the phone horizontally. */
export function placeAt(root: THREE.Object3D, pose: PoseLike, viewer: THREE.Vector3) {
  root.position.set(pose.position.x, pose.position.y, pose.position.z)
  const dx = viewer.x - root.position.x
  const dz = viewer.z - root.position.z
  root.quaternion.setFromAxisAngle(UP, Math.hypot(dx, dz) > 1e-6 ? Math.atan2(dx, dz) : 0)
}

/** No surface found: in the air a meter in front of the phone, slightly below eye level, facing it. */
export function placeInFront(root: THREE.Object3D, camera: THREE.Object3D, distance = 1, drop = 0.35) {
  const eye = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
  const fwd = new THREE.Vector3(0, 0, -1).transformDirection(camera.matrixWorld)
  fwd.y = 0
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1) // looking straight down/up
  fwd.normalize()
  placeAt(root, { position: eye.clone().addScaledVector(fwd, distance).add(new THREE.Vector3(0, -drop, 0)) }, eye)
}
