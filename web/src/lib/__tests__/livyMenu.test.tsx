// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import LivyMenuLink from '../../components/LivyMenuLink'
import querySource from '../../pages/Query.tsx?raw'
import type { Database } from '../../types'
import { setLocale } from '../translations'

const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

afterEach(() => {
  cleanup()
  setLocale('en')
  mockNavigate.mockReset()
})

describe('LivyMenuLink Component', () => {
  it('renders the Spark jobs button when selectedDb is spark and has_livy is true', () => {
    const db: Database = {
      id: 'db-spark-1',
      name: 'Spark Cluster',
      description: null,
      kind: 'spark',
      permission: 'read',
      has_livy: true,
    }
    const onSelect = vi.fn()
    render(<LivyMenuLink selectedDb={db} onSelect={onSelect} />)

    const jobsBtn = screen.getByRole('button', { name: /Spark Jobs/i })
    expect(jobsBtn).toBeDefined()
    fireEvent.click(jobsBtn)
    expect(mockNavigate).toHaveBeenCalledWith('/datasources/db-spark-1/spark-jobs')
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('renders the localized label in Chinese when locale is zh', () => {
    setLocale('zh')
    const db: Database = {
      id: 'db-1',
      name: 'Spark',
      description: null,
      kind: 'spark',
      permission: 'read',
      has_livy: true,
    }
    render(<LivyMenuLink selectedDb={db} onSelect={vi.fn()} />)
    expect(screen.getByText('Spark 作业')).toBeDefined()
  })

  it('renders null when selectedDb is null or undefined', () => {
    const { container: c1 } = render(<LivyMenuLink selectedDb={null} onSelect={vi.fn()} />)
    expect(c1.innerHTML).toBe('')

    const { container: c2 } = render(<LivyMenuLink selectedDb={undefined} onSelect={vi.fn()} />)
    expect(c2.innerHTML).toBe('')
  })

  it('does NOT render the Spark jobs entry when has_livy is false or undefined', () => {
    const dbNoLivy: Database = {
      id: 'db-spark-2',
      name: 'Spark No Livy',
      description: null,
      kind: 'spark',
      permission: 'read',
      has_livy: false,
    }
    const { container: c1 } = render(<LivyMenuLink selectedDb={dbNoLivy} onSelect={vi.fn()} />)
    expect(c1.innerHTML).toBe('')

    const dbUndefinedLivy: Database = {
      id: 'db-spark-3',
      name: 'Spark Undefined Livy',
      description: null,
      kind: 'spark',
      permission: 'read',
    }
    const { container: c2 } = render(<LivyMenuLink selectedDb={dbUndefinedLivy} onSelect={vi.fn()} />)
    expect(c2.innerHTML).toBe('')
  })

  it('does NOT render the Spark jobs entry for PostgreSQL, MySQL, or SQLite even if has_livy is set', () => {
    const db: Database = {
      id: 'db-other',
      name: 'Other DB',
      description: null,
      kind: 'postgres',
      permission: 'read',
      has_livy: true,
    }
    const { container } = render(<LivyMenuLink selectedDb={db} onSelect={vi.fn()} />)
    expect(container.innerHTML).toBe('')
  })
})

describe('LivyMenuLink Integration with Query.tsx', () => {
  it('imports LivyMenuLink and no longer imports LivyDialog', () => {
    expect(querySource).toContain("import LivyMenuLink from '../components/LivyMenuLink'")
    expect(querySource).not.toContain("import LivyDialog from '../components/LivyDialog'")
  })

  it('renders LivyMenuLink in both desktop and mobile dropdowns', () => {
    const matches = querySource.match(/<LivyMenuLink/g)
    expect(matches).toHaveLength(2)
  })

  it('no longer renders LivyDialog in Query.tsx', () => {
    expect(querySource).not.toContain('<LivyDialog')
  })
})
