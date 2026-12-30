import { useCallback, useEffect, useRef, useState } from 'react'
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
  const reqSeqRef = useRef(0)

  const loadBatches = useCallback(
    async (silent = false) => {
      if (!databaseId) return
      const seq = ++reqSeqRef.current
      if (!silent) {
        setLoading(true)
        setError('')
      }
      try {
        const res = await livyApi.listBatches(databaseId)
        if (seq !== reqSeqRef.current) return
        setBatches(res.results || [])
        setError('')
      } catch (err) {
        if (seq !== reqSeqRef.current) return
        if (!silent) {
          setError(err instanceof Error ? err.message : '')
        }
      } finally {
        if (!silent && seq === reqSeqRef.current) setLoading(false)
      }
    },
    [databaseId]
  )

  useEffect(() => {
    loadBatches()
    return () => {
      reqSeqRef.current++
    }
  }, [loadBatches])

  const hasActive = batches.some((b) => !TERMINAL_STATES.has(b.state.toLowerCase()))

  // Sequential polling (next tick scheduled only after the previous poll resolves) and paused
  // while the tab is hidden to avoid stacking concurrent requests on slow Livy backends.
  useEffect(() => {
    if (!options.autoRefresh || !hasActive) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      if (stopped) return
      timer = setTimeout(async () => {
        if (stopped) return
        if (typeof document === 'undefined' || !document.hidden) {
          await loadBatches(true)
        }
        schedule()
      }, 3000)
    }
    schedule()
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [options.autoRefresh, hasActive, loadBatches])

  return { batches, loading, error, hasActive, reload: loadBatches }
}
