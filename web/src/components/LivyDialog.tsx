import { useLocale } from '../hooks/useLocale'
import type { Database } from '../types'
import Dialog from './Dialog'
import LivyBatchesPanel from './LivyBatchesPanel'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  database: Database | null
}

export default function LivyDialog({ open, onOpenChange, database }: Props) {
  const { t } = useLocale()

  if (!database) return null

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        <div className="flex items-center gap-3">
          <span className="font-semibold text-ink-950">
            {t('livy.dialog_title')}
            <span className="ml-2 text-caption text-ink-500 font-normal">({database.name})</span>
          </span>
        </div>
      }
      className="max-w-4xl"
    >
      <LivyBatchesPanel databaseId={database.id} />
    </Dialog>
  )
}
