// «Кадр отрисован»: циклы отрисовки (3D, «Камера», AR) зовут после каждого кадра. Нужен тем, кто копирует
// кадр WebGL-холста: сразу после отрисовки буфер ещё цел, позже браузер может отдать пустой кадр.
const hooks = new Set<() => void>()
export const afterFrame = (cb: () => void) => { hooks.add(cb); return () => { hooks.delete(cb) } }
export function frameDone() { for (const cb of hooks) cb() }
