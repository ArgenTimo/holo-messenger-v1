// Размещение. От позы хит-теста берётся только точка. В момент постановки голограмма разворачивается
// лицом к телефону — только вокруг вертикали, без наклона. Дальше она стоит и за зрителем не поворачивается
// (решение 3 уточнено человеком 2026-10-09: ориентация считается один раз, при постановке).
import * as THREE from 'three'

export interface PoseLike {
  position: { x: number; y: number; z: number }
  orientation?: { x: number; y: number; z: number; w: number }
}

const UP = new THREE.Vector3(0, 1, 0)

/** Поставить в точку и развернуть лицевой стороной (+Z) к телефону по горизонтали. */
export function placeAt(root: THREE.Object3D, pose: PoseLike, viewer: THREE.Vector3) {
  root.position.set(pose.position.x, pose.position.y, pose.position.z)
  const dx = viewer.x - root.position.x
  const dz = viewer.z - root.position.z
  root.quaternion.setFromAxisAngle(UP, Math.hypot(dx, dz) > 1e-6 ? Math.atan2(dx, dz) : 0)
}

/** Поверхность не нашлась: в воздухе на метр перед телефоном и чуть ниже глаз, лицом к нему. */
export function placeInFront(root: THREE.Object3D, camera: THREE.Object3D, distance = 1, drop = 0.35) {
  const eye = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
  const fwd = new THREE.Vector3(0, 0, -1).transformDirection(camera.matrixWorld)
  fwd.y = 0
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1) // смотрит строго вниз/вверх
  fwd.normalize()
  placeAt(root, { position: eye.clone().addScaledVector(fwd, distance).add(new THREE.Vector3(0, -drop, 0)) }, eye)
}
