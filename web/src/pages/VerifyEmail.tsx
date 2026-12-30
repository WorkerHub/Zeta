import { useEffect, useRef, useState } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { CheckCircle, XCircle } from 'lucide-react'
import { authApi } from '../lib/api'
import { useLocale } from '../hooks/useLocale'
import Logo from '../components/Logo'
import AuthShell from '../components/AuthShell'

export default function VerifyEmail() {
  const { t } = useLocale()
  const [params] = useSearchParams()
  const [token] = useState(() => params.get('token') ?? '')
  const [status, setStatus] = useState<'loading' | 'success' | 'error'>('loading')
  const [message, setMessage] = useState('')
  const submittedTokenRef = useRef<string | null>(null)

  useEffect(() => {
    if (window.location.search) {
      window.history.replaceState(null, '', window.location.pathname)
    }
  }, [])

  useEffect(() => {
    if (!token) {
      setStatus('error')
      setMessage(t('errors.no_token'))
      return
    }
    // Single-use token: guard against React StrictMode double-invocation consuming it twice.
    if (submittedTokenRef.current === token) return
    submittedTokenRef.current = token
    let cancelled = false
    authApi
      .verifyEmail(token)
      .then((res) => {
        if (cancelled) return
        setStatus('success')
        setMessage(res.message)
      })
      .catch((err) => {
        if (cancelled) return
        setStatus('error')
        setMessage(err instanceof Error ? err.message : t('errors.verify_failed'))
      })
    return () => {
      cancelled = true
    }
  }, [token, t])

  return (
    <AuthShell>
      <div className="w-full max-w-sm">
        <div className="flex items-center justify-center gap-2 mb-8">
          <Logo size="md" />
          <span className="text-title text-ink-900">{t('app.name')}</span>
        </div>

        <div className="card p-6 text-center">
          {status === 'loading' && <p className="text-body text-ink-500">{t('auth.verify_title')}</p>}
          {status === 'success' && (
            <div className="space-y-4">
              <CheckCircle size={40} className="mx-auto text-success-600" />
              <p className="text-body text-ink-900">{message}</p>
              <Link to="/login" className="btn-primary inline-block">
                {t('auth.verify_success')}
              </Link>
            </div>
          )}
          {status === 'error' && (
            <div className="space-y-4">
              <XCircle size={40} className="mx-auto text-danger-600" />
              <p className="text-body text-danger-600">{message}</p>
              <Link to="/login" className="btn-secondary inline-block">
                {t('auth.verify_fail')}
              </Link>
            </div>
          )}
        </div>
      </div>
    </AuthShell>
  )
}
