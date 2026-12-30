import React from 'react'
import ReactDOM from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import App from './App'
import { getStoredLocale } from './lib/i18n'
import { loadLocale } from './lib/translations'
import './index.css'
import '@fontsource/inter/400.css'
import '@fontsource/inter/500.css'
import '@fontsource/inter/600.css'
import '@fontsource/inter/700.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'

// Service worker (autoUpdate): a new deployment installs, claims the clients and replaces the
// precached shell. Registered here rather than injected into index.html, because the CSP is
// script-src 'self' and an inline registration script would be blocked. A no-op in dev.
registerSW({ immediate: true })

async function bootstrap() {
  await loadLocale(getStoredLocale()).catch(() => {})
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>
  )
}

void bootstrap()
