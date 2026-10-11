// What gets cut out and built in volume (flat uses the same cutout): the sender chooses in the studio.
// auto — as before: the whole person, framing guessed from the silhouette.
// head / torso — head only (no shoulders) / waist up: the mask is cut at the neck; the depth model looks closer.
// full — the whole person. object — not a person: an object in the middle of the frame (the person model would not cut it out).
export const SUBJECTS = ['auto', 'head', 'torso', 'full', 'object'] as const
export type Subject = (typeof SUBJECTS)[number]
export const DEFAULT_SUBJECT: Subject = 'auto'
export const isSubject = (v: unknown): v is Subject => typeof v === 'string' && (SUBJECTS as readonly string[]).includes(v)
