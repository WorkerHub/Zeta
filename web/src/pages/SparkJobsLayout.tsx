import { ArrowLeft, List, Play } from 'lucide-react'
import { Link, Outlet, useLocation, useParams } from 'react-router-dom'
import Logo from '../components/Logo'
import { useLocale } from '../hooks/useLocale'

/**
 * Shared shell for the two Spark jobs pages (submit + list). It reuses the AdminLayout sidebar
 * pattern — desktop <aside> + mobile nav items inside the header — without inventing new styling.
 * Navigation between the two pages goes through the sidebar only.
 */
export default function SparkJobsLayout() {
  const loc = useLocation()
  const { id } = useParams<{ id: string }>()
  const { t } = useLocale()

  const nav = [
    { to: `/datasources/${id}/spark-jobs/new`, label: t('livy.batch_submit'), icon: Play },
    { to: `/datasources/${id}/spark-jobs`, label: t('livy.batch_list_title'), icon: List },
  ]

  // The two paths are nested (/new under the list path), so exact matching is required instead of
  // the startsWith used by AdminLayout for its sibling routes.
  const isActive = (to: string) => loc.pathname === to

  return (
    <div className="flex h-screen bg-ink-50">
      {/* Sidebar — desktop only */}
      <aside className="w-56 border-r border-ink-200 flex-col shrink-0 hidden sm:flex bg-ink-0">
        <div className="h-12 px-4 border-b border-ink-200 flex items-center gap-2.5">
          <Logo size="sm" />
          <span className="text-body-strong text-ink-900">{t('livy.batches')}</span>
        </div>
        <nav className="flex-1 p-2">
          {nav.map(({ to, label, icon: Icon }) => (
            <Link
              key={to}
              to={to}
              className={`flex items-center gap-2.5 px-3 py-2 rounded-lg text-body mb-0.5 transition-colors duration-(--duration-base) ${isActive(to) ? 'bg-brand-50 text-brand-700 dark:text-brand-300 font-medium' : 'text-ink-500 hover:bg-ink-100 hover:text-ink-900'}`}
            >
              <Icon size={15} />
              {label}
            </Link>
          ))}
        </nav>
        <div className="border-t border-ink-200 p-2">
          <Link
            to="/query"
            className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-body transition-colors duration-(--duration-base) text-ink-500 hover:bg-ink-100 hover:text-ink-900"
          >
            <ArrowLeft size={15} />
            {t('admin.back_to_query')}
          </Link>
        </div>
      </aside>

      {/* Right column: header + content */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {/* Header */}
        <header className="h-12 shrink-0 flex items-center gap-1 px-3 border-b border-ink-200 bg-ink-0">
          {/* Mobile nav items */}
          <div className="sm:hidden flex items-center gap-1 flex-1 overflow-hidden">
            <Link
              to="/query"
              aria-label={t('admin.back_to_query')}
              className="flex items-center gap-1 px-2 py-1.5 rounded-lg text-caption font-medium text-ink-500 hover:bg-ink-100 hover:text-ink-900 transition-colors duration-(--duration-base) shrink-0"
            >
              <ArrowLeft size={14} />
            </Link>
            {nav.map(({ to, label, icon: Icon }) => (
              <Link
                key={to}
                to={to}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-caption font-medium transition-colors duration-(--duration-base) shrink-0 ${isActive(to) ? 'bg-brand-50 text-brand-700 dark:text-brand-300' : 'text-ink-500'}`}
              >
                <Icon size={13} />
                {label}
              </Link>
            ))}
          </div>

          <div className="flex-1 hidden sm:block" />
        </header>

        {/* Content */}
        <main className="flex-1 overflow-auto">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
