// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SparkJobSubmitPage from '../../pages/SparkJobSubmit'
import { jarsApi, livyApi } from '../api'
import { fileSha256, putToUploadUrl } from '../jar-upload'

const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return { ...actual, useNavigate: () => mockNavigate }
})

vi.mock('../api', async () => {
  const actual = await vi.importActual('../api')
  return {
    ...actual,
    livyApi: { listBatches: vi.fn(), submitBatch: vi.fn() },
    jarsApi: { listUploads: vi.fn(), createUpload: vi.fn(), completeUpload: vi.fn(), signUpload: vi.fn() },
  }
})

vi.mock('../jar-upload', () => ({
  MAX_JAR_BYTES: 100,
  fileSha256: vi.fn(),
  putToUploadUrl: vi.fn(),
}))

const renderSubmit = () =>
  render(
    <MemoryRouter initialEntries={['/datasources/db-1/spark-jobs/new']}>
      <Routes>
        <Route path="/datasources/:id/spark-jobs/new" element={<SparkJobSubmitPage />} />
      </Routes>
    </MemoryRouter>
  )

const future = () => Math.floor(Date.now() / 1000) + 3600

beforeEach(() => {
  vi.clearAllMocks()
  mockNavigate.mockReset()
  vi.mocked(livyApi.listBatches).mockResolvedValue({ results: [] })
  vi.mocked(livyApi.submitBatch).mockResolvedValue({
    id: '2',
    batch_id: 2,
    file: 'x',
    class_name: null,
    created_at: 0,
    state: 'starting',
    appId: null,
  })
  vi.mocked(jarsApi.listUploads).mockResolvedValue({ results: [] })
  vi.mocked(fileSha256).mockResolvedValue('a'.repeat(64))
  vi.mocked(putToUploadUrl).mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
})

describe('SparkJobSubmitPage upload source', () => {
  it('reuses a recent upload and signs it at submit time', async () => {
    vi.mocked(jarsApi.listUploads).mockResolvedValue({
      results: [{ id: 'u1', filename: 'app.jar', size_bytes: 123, expires_at: future(), created_at: 1700000000 }],
    })
    vi.mocked(jarsApi.signUpload).mockResolvedValue({
      download_url: 'https://r2.example/signed-get',
      expires_at: future(),
    })

    renderSubmit()
    await waitFor(() => expect(livyApi.listBatches).toHaveBeenCalledWith('db-1'))

    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    await waitFor(() => expect(jarsApi.listUploads).toHaveBeenCalled())
    fireEvent.click(await screen.findByRole('button', { name: /app\.jar/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Submit Job' }))

    await waitFor(() => expect(jarsApi.signUpload).toHaveBeenCalledWith('u1'))
    await waitFor(() =>
      expect(livyApi.submitBatch).toHaveBeenCalledWith(
        'db-1',
        expect.objectContaining({ file: 'https://r2.example/signed-get' })
      )
    )
  })

  it('skips the transfer when the backend reuses the same hash', async () => {
    vi.mocked(jarsApi.createUpload).mockResolvedValue({
      reused: true,
      record: { id: 'u2', filename: 'app.jar', size_bytes: 3, sha256: 'a'.repeat(64), expires_at: future() },
    })
    vi.mocked(jarsApi.signUpload).mockResolvedValue({
      download_url: 'https://r2.example/signed-get',
      expires_at: future(),
    })

    renderSubmit()
    await waitFor(() => expect(livyApi.listBatches).toHaveBeenCalledWith('db-1'))

    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    const input = screen.getByLabelText('Choose file') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['abc'], 'app.jar')] } })

    await waitFor(() =>
      expect(jarsApi.createUpload).toHaveBeenCalledWith({
        filename: 'app.jar',
        size: 3,
        sha256: 'a'.repeat(64),
      })
    )
    expect(putToUploadUrl).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Submit Job' }))
    await waitFor(() =>
      expect(livyApi.submitBatch).toHaveBeenCalledWith(
        'db-1',
        expect.objectContaining({ file: 'https://r2.example/signed-get' })
      )
    )
  })

  it('blocks files over the size limit before any hashing or upload', async () => {
    renderSubmit()
    await waitFor(() => expect(livyApi.listBatches).toHaveBeenCalledWith('db-1'))

    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    const input = screen.getByLabelText('Choose file') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(101)], 'big.jar')] } })

    expect(await screen.findByText(/100MB limit/)).toBeDefined()
    expect(fileSha256).not.toHaveBeenCalled()
    expect(jarsApi.createUpload).not.toHaveBeenCalled()
  })
})
