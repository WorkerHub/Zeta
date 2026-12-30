import { preloadLocale } from './lib/translations'

await Promise.all([preloadLocale('en'), preloadLocale('zh')])
