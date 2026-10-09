// Размещение по хит-тесту. Решение 3: от позы берётся только точка. Поворот — единичный, всегда.
// Сообщение смотрит вдоль +Z пространства сессии, то есть туда, откуда человек начал AR. Это не расчёт
// ориентации, а её отсутствие: поставили — стоит, обходи вокруг.
import type * as THREE from 'three'

export interface PoseLike {
  position: { x: number; y: number; z: number }
  orientation?: { x: number; y: number; z: number; w: number }
}

export function placeAt(root: THREE.Object3D, pose: PoseLike) {
  root.position.set(pose.position.x, pose.position.y, pose.position.z)
  root.quaternion.identity()
}
