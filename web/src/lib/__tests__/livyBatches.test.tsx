// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SparkJobSubmitPage from '../../pages/SparkJobSubmit'
import SparkJobsPage from '../../pages/SparkJobs'
import { databasesApi, livyApi, sparkHistoryApi } from '../api'

const mockNavigate = vi.fn()
let openSpy: ReturnType<typeof vi.spyOn>
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

vi.mock('../api', () => ({
  databasesApi: {
    list: vi.fn(),
  },
  livyApi: {
    listBatches: vi.fn(),
    submitBatch: vi.fn(),
    getBatchLog: vi.fn(),
    terminateBatch: vi.fn(),
  },
  sparkHistoryApi: {
    createSession: vi.fn(),
  },
}))

const renderJobs = () =>
  render(
    <MemoryRouter initialEntries={['/datasources/db-1/spark-jobs']}>
      <Routes>
        <Route path="/datasources/:id/spark-jobs" element={<SparkJobsPage />} />
      </Routes>
    </MemoryRouter>
  )

const renderSubmit = () =>
  render(
    <MemoryRouter initialEntries={['/datasources/db-1/spark-jobs/new']}>
      <Routes>
        <Route path="/datasources/:id/spark-jobs/new" element={<SparkJobSubmitPage />} />
      </Routes>
    </MemoryRouter>
  )

beforeEach(() => {
  vi.clearAllMocks()
  mockNavigate.mockReset()
  openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
  vi.mocked(databasesApi.list).mockResolvedValue([])
  vi.mocked(sparkHistoryApi.createSession).mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('SparkJobsPage', () => {
  it('lists batches with submitted-at, jar, state and log expansion', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'https://example.com/app.jar',
          class_name: 'org.example.Main',
          created_at: 1700000000,
          state: 'running',
          appId: 'app-1',
        },
      ],
    })
    vi.mocked(livyApi.getBatchLog).mockResolvedValue({
      id: 1,
      from: 0,
      size: 2,
      total: 2,
      log: ['driver line 1', 'driver line 2'],
    })

    renderJobs()

    await waitFor(() => {
      expect(livyApi.listBatches).toHaveBeenCalledWith('db-1')
    })

    expect(screen.getByText('https://example.com/app.jar')).toBeDefined()
    expect(screen.getByText('running')).toBeDefined()
    expect(screen.getByText(/2023/)).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: /Driver Log/i }))

    await waitFor(() => {
      expect(livyApi.getBatchLog).toHaveBeenCalledWith('db-1', 1, { size: 100 })
    })
    expect(await screen.findByText('driver line 1')).toBeDefined()
    expect(await screen.findByText('driver line 2')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: /Driver Log/i }))
    expect(screen.queryByText('driver line 1')).toBeNull()
  })

  it('terminates a non-terminal batch and refreshes the list', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'task.jar',
          class_name: null,
          created_at: 1700000000,
          state: 'running',
          appId: 'app-1',
        },
      ],
    })
    vi.mocked(livyApi.terminateBatch).mockResolvedValue({ status: 'killed' })

    renderJobs()

    await waitFor(() => {
      expect(screen.getByText('task.jar')).toBeDefined()
    })

    fireEvent.click(screen.getByRole('button', { name: /Terminate/i }))

    await waitFor(() => {
      expect(livyApi.terminateBatch).toHaveBeenCalledWith('db-1', 1)
      expect(livyApi.listBatches).toHaveBeenCalledTimes(2)
    })
  })

  it('shows the Spark UI row action only when History Server is configured and the batch has an appId', async () => {
    vi.mocked(databasesApi.list).mockResolvedValue([
      { id: 'db-1', name: 'Spark', description: null, kind: 'spark', permission: 'read', has_history_server: true },
    ])
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'a.jar',
          class_name: null,
          created_at: 1700000000,
          state: 'success',
          appId: 'app-123',
        },
        {
          id: '2',
          batch_id: 2,
          file: 'b.jar',
          class_name: null,
          created_at: 1700000001,
          state: 'success',
          appId: null,
        },
      ],
    })

    renderJobs()

    await waitFor(() => {
      expect(screen.getByText('a.jar')).toBeDefined()
    })

    const sparkUiButtons = screen.getAllByRole('button', { name: /Spark UI/i })
    expect(sparkUiButtons).toHaveLength(1)

    fireEvent.click(sparkUiButtons[0]!)

    await waitFor(() => {
      expect(sparkHistoryApi.createSession).toHaveBeenCalledWith('db-1')
    })
    await waitFor(() => {
      expect(openSpy).toHaveBeenCalledWith('/spark-history/history/app-123/', '_blank', 'noopener,noreferrer')
    })
  })

  it('hides the Spark UI row action when the datasource has no History Server configured', async () => {
    vi.mocked(databasesApi.list).mockResolvedValue([
      { id: 'db-1', name: 'Spark', description: null, kind: 'spark', permission: 'read', has_history_server: false },
    ])
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'a.jar',
          class_name: null,
          created_at: 1700000000,
          state: 'success',
          appId: 'app-123',
        },
      ],
    })

    renderJobs()

    await waitFor(() => {
      expect(screen.getByText('a.jar')).toBeDefined()
    })

    expect(screen.queryByRole('button', { name: /Spark UI/i })).toBeNull()
  })
})

describe('SparkJobSubmitPage', () => {
  it('submits the four-section form with parsed dependencies and conf', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({ results: [] })
    vi.mocked(livyApi.submitBatch).mockResolvedValue({
      id: '2',
      batch_id: 2,
      file: 'https://example.com/job.jar',
      class_name: 'org.example.Job',
      created_at: 1700000001,
      state: 'starting',
      appId: null,
    })

    renderSubmit()

    await waitFor(() => {
      expect(livyApi.listBatches).toHaveBeenCalledWith('db-1')
    })

    fireEvent.change(screen.getByLabelText(/Jar Source/i), {
      target: { value: 'https://example.com/job.jar' },
    })
    fireEvent.change(screen.getByLabelText(/Main Class/i), {
      target: { value: 'org.example.Job' },
    })
    fireEvent.change(screen.getByLabelText(/Arguments/i), {
      target: { value: 'arg1 arg2' },
    })

    fireEvent.click(screen.getByRole('button', { name: /Dependencies/i }))
    fireEvent.change(screen.getByLabelText(/Dependency Jars/i), {
      target: { value: 'a.jar, https://example.com/b.jar' },
    })
    fireEvent.change(screen.getByLabelText(/^Files$/i), {
      target: { value: 'data.csv' },
    })

    fireEvent.click(screen.getByRole('button', { name: /Advanced/i }))
    fireEvent.change(screen.getByLabelText('key'), {
      target: { value: 'spark.sql.shuffle.partitions' },
    })
    fireEvent.change(screen.getByLabelText('value'), {
      target: { value: '8' },
    })

    fireEvent.click(screen.getByRole('button', { name: /Submit Job/i }))

    await waitFor(() => {
      expect(livyApi.submitBatch).toHaveBeenCalledWith('db-1', {
        file: 'https://example.com/job.jar',
        className: 'org.example.Job',
        args: ['arg1', 'arg2'],
        jars: ['a.jar', 'https://example.com/b.jar'],
        files: ['data.csv'],
        pyFiles: [],
        archives: [],
        driverMemory: '1g',
        executorMemory: '1g',
        conf: { 'spark.sql.shuffle.partitions': '8' },
      })
    })
    expect(mockNavigate).toHaveBeenCalledWith('/datasources/db-1/spark-jobs')
  })

  it('blocks submission and shows a hint when executor memory exceeds 1.5g', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({ results: [] })

    renderSubmit()

    await waitFor(() => {
      expect(livyApi.listBatches).toHaveBeenCalledWith('db-1')
    })

    fireEvent.change(screen.getByLabelText(/Jar Source/i), {
      target: { value: 'https://example.com/job.jar' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Resources/i }))
    fireEvent.change(screen.getByLabelText(/Executor Memory/i), {
      target: { value: '1.6g' },
    })

    expect(screen.getByText('Executor memory cannot exceed 1.5g.')).toBeDefined()
    expect((screen.getByRole('button', { name: /Submit Job/i }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('rejects reserved conf keys and does not submit', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({ results: [] })

    renderSubmit()

    await waitFor(() => {
      expect(livyApi.listBatches).toHaveBeenCalledWith('db-1')
    })

    fireEvent.change(screen.getByLabelText(/Jar Source/i), {
      target: { value: 'https://example.com/job.jar' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Advanced/i }))
    fireEvent.change(screen.getByLabelText('key'), {
      target: { value: 'spark.driver.memory' },
    })
    fireEvent.change(screen.getByLabelText('value'), {
      target: { value: '2g' },
    })

    fireEvent.click(screen.getByRole('button', { name: /Submit Job/i }))

    await waitFor(() => {
      expect(
        screen.getByText('spark.driver.memory / spark.executor.memory belong in the Resources section.')
      ).toBeDefined()
    })
    expect(livyApi.submitBatch).not.toHaveBeenCalled()
  })

  it('disables submit and links to the list when a job is running', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'task.jar',
          class_name: null,
          created_at: 1700000000,
          state: 'running',
          appId: 'app-1',
        },
      ],
    })

    renderSubmit()

    await waitFor(() => {
      expect(screen.getByText(/still running/i)).toBeDefined()
    })
    expect((screen.getByRole('button', { name: /Submit Job/i }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('link', { name: /View jobs/i })).toBeDefined()
  })
})
