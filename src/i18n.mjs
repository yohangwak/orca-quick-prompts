import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const api = require('../locales.js')

export const {
  SUPPORTED_LOCALES,
  MESSAGES,
  DEFAULT_SAMPLES,
  resolveLocale,
  createTranslator
} = api
