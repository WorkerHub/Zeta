import { useCallback, useEffect, useState } from 'react'
import { livyApi } from '../lib/api'
import type { LivyBatch } from '../types'

const TERMINAL_STATES = new Set(['success', 'dead', 'killed', 'error', 'unknown'])

interface Options {
  /** Keep polling while any batch is non-terminal, matching the old panel's behaviour. */
  autoRefresh?: boolean
}

/** Shared batch-list state for the Spark jobs list page and the submit page. */
export function useLivyBatches(databaseId: string | undefined, options: Options = {}) {
  const [batches, setBatches] = useState<LivyBatch[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const loadBatches = useCallback(
    async (silent = false) => {
      if (!databaseId) return
      if (!silent) setLoading(true)
      setError('')
      try {
        const res = await livyApi.listBatches(databaseId)
        setBatches(res.results || [])
      } catch (err) {
        if (!silent) {
          setError(err instanceof Error ? err.message : '')
        }
      } finally {
        if (!silent) setLoading(false)
      }
    },
    [databaseId]
  )

  useEffect(() => {
    loadBatches()
  }, [loadBatches])

  const hasActive = batches.some((b) => !TERMINAL_STATES.has(b.state.toLowerCase()))

  useEffect(() => {
    if (!options.autoRefresh || !hasActive) return
    const interval = setInterval(() => {
      loadBatches(true)
    }, 3000)
    return () => clearInterval(interval)
  }, [options.autoRefresh, hasActive, loadBatches])

  return { batches, loading, error, hasActive, reload: loadBatches }
}
