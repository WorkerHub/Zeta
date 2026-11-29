import { Layers } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import { useLocale } from '../hooks/useLocale'
import type { Database } from '../types'

interface Props {
  selectedDb: Database | null | undefined
  onSelect: () => void
}

/**
 * The Spark jobs entry rendered at the bottom of the database switcher dropdown: only visible when
 * the currently selected target is Spark and its Livy credentials are configured (`has_livy: true`).
 * Clicking it navigates to the Spark jobs list page and closes the dropdown.
 */
export default function LivyMenuLink({ selectedDb, onSelect }: Props) {
  const { t } = useLocale()
  const navigate = useNavigate()

  if (selectedDb?.kind !== 'spark' || !selectedDb.has_livy) {
    return null
  }

  const handleClick = () => {
    if (!selectedDb.id) return
    navigate(`/datasources/${selectedDb.id}/spark-jobs`)
    onSelect()
  }

  return (
    <>
      <hr className="h-px bg-ink-200 border-0" />
      <button
        type="button"
        onClick={handleClick}
        className="flex items-center justify-between w-full px-4 py-2.5 text-body text-ink-700 hover:bg-ink-100 transition-colors duration-(--duration-base) text-left"
      >
        <span>{t('livy.batches')}</span>
        <Layers size={13} className="text-ink-400 shrink-0" aria-hidden="true" />
      </button>
    </>
  )
}
