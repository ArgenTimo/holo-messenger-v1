// "Frame rendered": render loops (3D, "Camera", AR) call it after every frame. Needed by whoever copies
// a WebGL canvas frame: right after rendering the buffer is still intact, later the browser may return an empty frame.
const hooks = new Set<() => void>()
export const afterFrame = (cb: () => void) => { hooks.add(cb); return () => { hooks.delete(cb) } }
export function frameDone() { for (const cb of hooks) cb() }
