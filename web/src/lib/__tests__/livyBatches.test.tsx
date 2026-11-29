// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LivyBatchesPanel from '../../components/LivyBatchesPanel'
import { livyApi } from '../api'

vi.mock('../api', () => ({
  livyApi: {
    listBatches: vi.fn(),
    submitBatch: vi.fn(),
    getBatchLog: vi.fn(),
    terminateBatch: vi.fn(),
  },
}))

describe('LivyBatchesPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    cleanup()
  })

  it('renders submit form and lists batches', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'https://example.com/app.jar',
          class_name: 'org.example.Main',
          created_at: 1700000000000,
          state: 'success',
          appId: 'app-batch-1',
        },
      ],
    })

    render(<LivyBatchesPanel databaseId="db-1" />)

    await waitFor(() => {
      expect(livyApi.listBatches).toHaveBeenCalledWith('db-1')
    })

    expect(screen.getByText('https://example.com/app.jar')).toBeDefined()
    expect(screen.getByText('org.example.Main')).toBeDefined()
    expect(screen.getByText('success')).toBeDefined()
  })

  it('submits a batch with jar URL, class name, and space-split args', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({ results: [] })
    vi.mocked(livyApi.submitBatch).mockResolvedValue({
      id: '2',
      batch_id: 2,
      file: 'https://example.com/job.jar',
      class_name: 'org.example.Job',
      created_at: 1700000001000,
      state: 'starting',
      appId: null,
    })

    render(<LivyBatchesPanel databaseId="db-1" />)

    const fileInput = screen.getByLabelText(/Jar Source/i)
    const classInput = screen.getByLabelText(/Main Class/i)
    const argsInput = screen.getByLabelText(/Arguments/i)

    fireEvent.change(fileInput, { target: { value: 'https://example.com/job.jar' } })
    fireEvent.change(classInput, { target: { value: 'org.example.Job' } })
    fireEvent.change(argsInput, { target: { value: 'arg1  arg2' } })

    const submitBtn = screen.getByRole('button', { name: /Submit Batch/i })
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(livyApi.submitBatch).toHaveBeenCalledWith('db-1', {
        file: 'https://example.com/job.jar',
        className: 'org.example.Job',
        args: ['arg1', 'arg2'],
      })
    })
  })

  it('submits a batch with filename only when file toggle is selected', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({ results: [] })
    vi.mocked(livyApi.submitBatch).mockResolvedValue({
      id: '3',
      batch_id: 3,
      file: 'local-app.jar',
      class_name: null,
      created_at: 1700000002000,
      state: 'starting',
      appId: null,
    })

    render(<LivyBatchesPanel databaseId="db-1" />)

    const fileToggle = screen.getByRole('button', { name: /File Name/i })
    fireEvent.click(fileToggle)

    const fileInput = screen.getByPlaceholderText(/app.jar \(filename only\)/i)
    fireEvent.change(fileInput, { target: { value: 'local-app.jar' } })

    const submitBtn = screen.getByRole('button', { name: /Submit Batch/i })
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(livyApi.submitBatch).toHaveBeenCalledWith('db-1', {
        file: 'local-app.jar',
        className: undefined,
        args: undefined,
      })
    })
  })

  it('fetches and views driver log on demand', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '10',
          batch_id: 10,
          file: 'task.jar',
          class_name: null,
          created_at: 1700000003000,
          state: 'running',
          appId: 'app-10',
        },
      ],
    })
    vi.mocked(livyApi.getBatchLog).mockResolvedValue({
      id: 10,
      from: 0,
      size: 2,
      total: 2,
      log: ['Driver log line 1', 'Driver log line 2'],
    })

    render(<LivyBatchesPanel databaseId="db-1" />)

    await waitFor(() => {
      expect(screen.getByText('task.jar')).toBeDefined()
    })

    const logBtn = screen.getByRole('button', { name: /Driver Log/i })
    fireEvent.click(logBtn)

    await waitFor(() => {
      expect(livyApi.getBatchLog).toHaveBeenCalledWith('db-1', 10, { size: 100 })
    })

    expect(await screen.findByText(/Driver log line 1/)).toBeDefined()
    expect(await screen.findByText(/Driver log line 2/)).toBeDefined()

    const closeBtn = screen.getByTitle(/Close Log/i)
    fireEvent.click(closeBtn)

    expect(screen.queryByText(/Driver log line 1/)).toBeNull()
  })

  it('fetches driver log tail when total lines exceed 100', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '20',
          batch_id: 20,
          file: 'task20.jar',
          class_name: null,
          created_at: 1700000004000,
          state: 'success',
          appId: 'app-20',
        },
      ],
    })
    vi.mocked(livyApi.getBatchLog)
      .mockResolvedValueOnce({
        id: 20,
        from: 0,
        size: 100,
        total: 250,
        log: ['head line 0', 'head line 1'],
      })
      .mockResolvedValueOnce({
        id: 20,
        from: 150,
        size: 100,
        total: 250,
        log: ['tail line 150', 'tail line 249'],
      })

    render(<LivyBatchesPanel databaseId="db-1" />)

    await waitFor(() => {
      expect(screen.getByText('task20.jar')).toBeDefined()
    })

    const logBtn = screen.getByRole('button', { name: /Driver Log/i })
    fireEvent.click(logBtn)

    await waitFor(() => {
      expect(livyApi.getBatchLog).toHaveBeenNthCalledWith(1, 'db-1', 20, { size: 100 })
      expect(livyApi.getBatchLog).toHaveBeenNthCalledWith(2, 'db-1', 20, { from: 150, size: 100 })
    })

    expect(await screen.findByText(/tail line 150/)).toBeDefined()
    expect(await screen.findByText(/tail line 249/)).toBeDefined()
    expect(screen.queryByText(/head line 0/)).toBeNull()
  })

  it('disables submit and shows a hint while a batch is active', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'task.jar',
          class_name: null,
          created_at: 1700000000000,
          state: 'running',
          appId: 'app-1',
        },
      ],
    })

    render(<LivyBatchesPanel databaseId="db-1" />)

    await waitFor(() => {
      expect(screen.getByText('task.jar')).toBeDefined()
    })

    const fileInput = screen.getByLabelText(/Jar Source/i)
    fireEvent.change(fileInput, { target: { value: 'https://example.com/job.jar' } })

    const submitBtn = screen.getByRole('button', { name: /Submit Batch/i })
    expect((submitBtn as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/still running/i)).toBeDefined()
  })

  it('terminates a non-terminal batch and refreshes the list', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({
      results: [
        {
          id: '1',
          batch_id: 1,
          file: 'task.jar',
          class_name: null,
          created_at: 1700000000000,
          state: 'running',
          appId: 'app-1',
        },
      ],
    })
    vi.mocked(livyApi.terminateBatch).mockResolvedValue({ status: 'killed' })

    render(<LivyBatchesPanel databaseId="db-1" />)

    await waitFor(() => {
      expect(screen.getByText('task.jar')).toBeDefined()
    })

    const terminateBtn = screen.getByRole('button', { name: /Terminate/i })
    fireEvent.click(terminateBtn)

    await waitFor(() => {
      expect(livyApi.terminateBatch).toHaveBeenCalledWith('db-1', 1)
      expect(livyApi.listBatches).toHaveBeenCalledTimes(2)
    })
  })

  it('shows the backend rejection message verbatim when submit is rejected', async () => {
    vi.mocked(livyApi.listBatches).mockResolvedValue({ results: [] })
    vi.mocked(livyApi.submitBatch).mockRejectedValue(
      new Error('A batch job is already running for this Spark database. Wait for it to finish, or terminate it first.')
    )

    render(<LivyBatchesPanel databaseId="db-1" />)

    const fileInput = screen.getByLabelText(/Jar Source/i)
    fireEvent.change(fileInput, { target: { value: 'https://example.com/job.jar' } })

    const submitBtn = screen.getByRole('button', { name: /Submit Batch/i })
    fireEvent.click(submitBtn)

    await waitFor(() => {
      expect(
        screen.getByText(
          'A batch job is already running for this Spark database. Wait for it to finish, or terminate it first.'
        )
      ).toBeDefined()
    })
  })
})
