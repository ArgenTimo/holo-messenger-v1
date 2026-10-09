import { randomBytes, randomInt } from 'node:crypto'

// 12 символов без визуально похожих 0 O l 1 I (docs/08), криптографический источник (docs/09)
export const TOKEN_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export const TOKEN_RE = /^[23456789A-HJ-NP-Za-km-z]{12}$/

export function newToken(): string {
  let t = ''
  for (let i = 0; i < 12; i++) t += TOKEN_ALPHABET[randomInt(TOKEN_ALPHABET.length)]
  return t
}

export const newId = () => `m_${randomBytes(4).toString('hex')}`
export const newDeleteKey = () => randomBytes(16).toString('base64url')
export const ID_RE = /^m_[0-9a-f]{8}$/
