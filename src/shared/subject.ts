// Что вырезается и строится в объёме (и в плоском — та же вырезка): решает отправитель в студии.
// auto — как было: весь человек, кадрирование угадывается по силуэту.
// head / torso — только голова (без плеч) / по пояс: маска режется по шее; модель глубины смотрит крупнее.
// full — человек целиком. object — не человек: предмет в центре кадра (модель людей его не вырежет).
export const SUBJECTS = ['auto', 'head', 'torso', 'full', 'object'] as const
export type Subject = (typeof SUBJECTS)[number]
export const DEFAULT_SUBJECT: Subject = 'auto'
export const isSubject = (v: unknown): v is Subject => typeof v === 'string' && (SUBJECTS as readonly string[]).includes(v)
