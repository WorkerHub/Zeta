import { describe, it, expect } from 'vitest'
import {
  canSaveForm,
  connectionPatch,
  connectionTouched,
  masterUrlTouched,
  providerPrefill,
  publishLinkMissingToken,
  sparkHistoryTouched,
  sparkJobsTouched,
  sparkUiTouched,
  workerUrlTouched,
} from '../database-form'
import { connectionSignature } from '../connection-string'

const untouched = { url: '', appToken: '' }
const tested = (values: { url: string; appToken?: string }, kind: 'postgres' | 'mysql' | 'spark') =>
  connectionSignature({ kind, url: values.url, appToken: values.appToken })

const sparkValues = { url: 'https://spark.example.com/?_token=platform-token', appToken: 'a' }

describe('connectionTouched', () => {
  it('is false only while every field is blank', () => {
    expect(connectionTouched(untouched)).toBe(false)
    expect(connectionTouched({ url: '  ', appToken: '' })).toBe(false)
    expect(connectionTouched({ url: '', appToken: 'a' })).toBe(true)
  })
})

describe('sparkUiTouched', () => {
  it('is false while the publish link stays blank', () => {
    expect(sparkUiTouched(untouched)).toBe(false)
    expect(sparkUiTouched({ ...untouched, sparkUiUrl: '   ' })).toBe(false)
  })

  it('is true once the publish link has text', () => {
    expect(sparkUiTouched({ ...untouched, sparkUiUrl: 'https://ui.example.com/?_token=t' })).toBe(true)
  })
})

describe('sparkJobsTouched', () => {
  it('is false while the publish link stays blank', () => {
    expect(sparkJobsTouched(untouched)).toBe(false)
    expect(sparkJobsTouched({ ...untouched, sparkJobsUrl: '   ' })).toBe(false)
  })

  it('is true once the publish link has text', () => {
    expect(sparkJobsTouched({ ...untouched, sparkJobsUrl: 'https://jobs.example.com/?_token=t' })).toBe(true)
  })
})

describe('sparkHistoryTouched', () => {
  it('is false while the publish link stays blank', () => {
    expect(sparkHistoryTouched(untouched)).toBe(false)
    expect(sparkHistoryTouched({ ...untouched, historyServerUrl: '   ' })).toBe(false)
  })

  it('is true once the publish link has text', () => {
    expect(sparkHistoryTouched({ ...untouched, historyServerUrl: 'https://history.example.com/?_token=t' })).toBe(true)
  })
})

describe('workerUrlTouched', () => {
  it('is false while the publish link stays blank', () => {
    expect(workerUrlTouched(untouched)).toBe(false)
    expect(workerUrlTouched({ ...untouched, workerUrl: '   ' })).toBe(false)
  })

  it('is true once the publish link has text', () => {
    expect(workerUrlTouched({ ...untouched, workerUrl: 'https://worker-ui.example.com/?_token=t' })).toBe(true)
  })
})

describe('masterUrlTouched', () => {
  it('is false while the publish link stays blank', () => {
    expect(masterUrlTouched(untouched)).toBe(false)
    expect(masterUrlTouched({ ...untouched, masterUrl: '   ' })).toBe(false)
  })

  it('is true once the publish link has text', () => {
    expect(masterUrlTouched({ ...untouched, masterUrl: 'https://master.example.com/?_token=t' })).toBe(true)
  })
})

describe('publishLinkMissingToken', () => {
  it('is false for a blank value', () => {
    expect(publishLinkMissingToken()).toBe(false)
    expect(publishLinkMissingToken('')).toBe(false)
    expect(publishLinkMissingToken('   ')).toBe(false)
  })

  it('is false when the link carries an address token', () => {
    expect(publishLinkMissingToken('https://spark.example.com/?_token=t')).toBe(false)
    expect(publishLinkMissingToken('https://spark.example.com/path?token=t')).toBe(false)
  })

  it('is true for a clean link without a token', () => {
    expect(publishLinkMissingToken('https://spark.example.com')).toBe(true)
    expect(publishLinkMissingToken('https://spark.example.com/path?other=1')).toBe(true)
  })

  it('is true when the token parameter carries a blank value', () => {
    expect(publishLinkMissingToken('https://spark.example.com/?_token=')).toBe(true)
    expect(publishLinkMissingToken('https://spark.example.com/?_token=   ')).toBe(true)
  })

  it('does not report a token for a value that is not a URL', () => {
    expect(publishLinkMissingToken('not a url')).toBe(false)
  })
})

describe('canSaveForm', () => {
  it('needs a passing test for a new pasted-value target', () => {
    const values = { url: 'postgresql://u:p@host/db', appToken: '' }
    const base = { mode: 'add' as const, kind: 'postgres' as const, name: '', cfDatabaseId: '', values }
    expect(canSaveForm({ ...base, testedSignature: null })).toBe(false)
    expect(canSaveForm({ ...base, testedSignature: tested(values, 'postgres') })).toBe(true)
  })

  it('needs an account database picked for a new D1 target', () => {
    const base = {
      mode: 'add' as const,
      kind: 'sqlite' as const,
      name: '',
      values: untouched,
      testedSignature: null,
      cfDatabaseId: '',
    }
    expect(canSaveForm({ ...base, cfDatabaseId: '' })).toBe(false)
    expect(canSaveForm({ ...base, cfDatabaseId: 'uuid' })).toBe(true)
  })

  it('lets a rename of a saved target through without a test', () => {
    const args = {
      mode: 'edit' as const,
      kind: 'postgres' as const,
      name: 'Analytics',
      cfDatabaseId: '',
      values: untouched,
      testedSignature: null,
    }
    expect(canSaveForm(args)).toBe(true)
    expect(canSaveForm({ ...args, name: '   ' })).toBe(false)
  })

  it('demands a test again as soon as the pasted values change', () => {
    const values = { url: 'postgresql://u:p@new/db', appToken: '' }
    const args = {
      mode: 'edit' as const,
      kind: 'postgres' as const,
      name: 'Analytics',
      cfDatabaseId: '',
      values,
      testedSignature: null,
    }
    expect(canSaveForm(args)).toBe(false)
    expect(canSaveForm({ ...args, testedSignature: tested(values, 'postgres') })).toBe(true)
  })

  it('will not save a Spark target whose main connection is only partly filled in', () => {
    const args = {
      mode: 'edit' as const,
      kind: 'spark' as const,
      name: 'Spark',
      cfDatabaseId: '',
      values: { url: 'https://spark.example.com/?_token=t', appToken: '' },
      testedSignature: null,
    }
    expect(canSaveForm(args)).toBe(false)
    // Even with a stale signature that matched something else
    expect(canSaveForm({ ...args, testedSignature: JSON.stringify(['spark']) })).toBe(false)
  })

  it('refuses a Spark publish link that lacks its address token', () => {
    const base = {
      mode: 'add' as const,
      kind: 'spark' as const,
      name: 'Spark',
      cfDatabaseId: '',
      testedSignature: tested(sparkValues, 'spark'),
    }
    expect(canSaveForm({ ...base, values: { ...sparkValues, url: 'https://spark.example.com' } })).toBe(false)
    expect(canSaveForm({ ...base, values: { ...sparkValues, sparkUiUrl: 'https://ui.example.com' } })).toBe(false)
    expect(canSaveForm({ ...base, values: { ...sparkValues, sparkJobsUrl: 'https://jobs.example.com' } })).toBe(false)
    expect(canSaveForm({ ...base, values: { ...sparkValues, historyServerUrl: 'https://history.example.com' } })).toBe(
      false
    )
    expect(canSaveForm({ ...base, values: { ...sparkValues, masterUrl: 'https://master.example.com' } })).toBe(false)
  })

  it('allows saving a valid Spark registration in add mode once tested', () => {
    const base = {
      mode: 'add' as const,
      kind: 'spark' as const,
      name: 'Spark',
      cfDatabaseId: '',
      testedSignature: tested(sparkValues, 'spark'),
    }
    expect(canSaveForm({ ...base, values: sparkValues })).toBe(true)
    expect(
      canSaveForm({
        ...base,
        values: {
          ...sparkValues,
          sparkUiUrl: 'https://ui.example.com/?_token=t',
          sparkJobsUrl: 'https://jobs.example.com/?_token=t',
          historyServerUrl: 'https://history.example.com/?_token=t',
          workerUrl: 'https://worker.example.com/?_token=t',
          masterUrl: 'https://master.example.com/?_token=t',
        },
      })
    ).toBe(true)
  })

  it('allows saving an updated optional publish link in edit mode without re-testing the main connection', () => {
    const args = {
      mode: 'edit' as const,
      kind: 'spark' as const,
      name: 'Spark',
      cfDatabaseId: '',
      values: { ...untouched, sparkUiUrl: 'https://ui.example.com/?_token=t' },
      testedSignature: null,
    }
    expect(canSaveForm(args)).toBe(true)

    // Refuses if the publish link is filled but carries no token
    expect(canSaveForm({ ...args, values: { ...untouched, sparkUiUrl: 'https://ui.example.com' } })).toBe(false)
  })
})

describe('connectionPatch', () => {
  it('sends nothing while the fields stay blank', () => {
    expect(connectionPatch('postgres', untouched)).toBe(null)
  })

  it('sends the trimmed connection string for a SQL engine', () => {
    expect(connectionPatch('mysql', { url: '  mysql://u:p@host/db  ', appToken: '' })).toEqual({
      connection_url: 'mysql://u:p@host/db',
    })
  })

  it('sends the Spark main connection as one group, and nothing while it is incomplete', () => {
    expect(connectionPatch('spark', { url: 'https://spark.example.com/?_token=t', appToken: '' })).toBe(null)
    expect(connectionPatch('spark', { url: ' https://spark.example.com/?_token=t ', appToken: ' a ' })).toEqual({
      connection_url: 'https://spark.example.com/?_token=t',
      app_token: 'a',
    })
  })

  it('includes the trimmed Spark UI publish link when present', () => {
    expect(
      connectionPatch('spark', {
        ...sparkValues,
        sparkUiUrl: ' https://spark-ui.example.com/?_token=t ',
      })
    ).toEqual({
      connection_url: sparkValues.url,
      app_token: sparkValues.appToken,
      ui_url: 'https://spark-ui.example.com/?_token=t',
    })
  })

  it('sends only the Spark UI publish link in edit mode when the main connection is untouched', () => {
    expect(
      connectionPatch('spark', {
        url: '',
        appToken: '',
        sparkUiUrl: 'https://spark-ui.example.com/?_token=t',
      })
    ).toEqual({ ui_url: 'https://spark-ui.example.com/?_token=t' })
  })

  it('returns null when a Spark UI publish link lacks its token', () => {
    expect(
      connectionPatch('spark', {
        ...sparkValues,
        sparkUiUrl: 'https://spark-ui.example.com',
      })
    ).toBe(null)
  })

  it('includes the trimmed Spark Jobs publish link as livy_url', () => {
    expect(
      connectionPatch('spark', {
        ...sparkValues,
        sparkJobsUrl: ' https://spark-jobs.example.com/?_token=t ',
      })
    ).toEqual({
      connection_url: sparkValues.url,
      app_token: sparkValues.appToken,
      livy_url: 'https://spark-jobs.example.com/?_token=t',
    })
  })

  it('includes the trimmed History Server publish link', () => {
    expect(
      connectionPatch('spark', {
        ...sparkValues,
        historyServerUrl: ' https://history.example.com/?_token=t ',
      })
    ).toEqual({
      connection_url: sparkValues.url,
      app_token: sparkValues.appToken,
      history_url: 'https://history.example.com/?_token=t',
    })
  })

  it('includes the trimmed Worker UI publish link', () => {
    expect(
      connectionPatch('spark', {
        ...sparkValues,
        workerUrl: ' https://worker.example.com/?_token=t ',
      })
    ).toEqual({
      connection_url: sparkValues.url,
      app_token: sparkValues.appToken,
      worker_ui_url: 'https://worker.example.com/?_token=t',
    })
  })

  it('includes the trimmed Master publish link', () => {
    expect(
      connectionPatch('spark', {
        ...sparkValues,
        masterUrl: ' https://master.example.com/?_token=t ',
      })
    ).toEqual({
      connection_url: sparkValues.url,
      app_token: sparkValues.appToken,
      master_ui_url: 'https://master.example.com/?_token=t',
    })
  })
})

describe('providerPrefill', () => {
  it("starts from the admin's own text", () => {
    expect(providerPrefill({ provider_custom: 'Aiven' })).toBe('Aiven')
  })

  it('stays empty when nothing was customised, whatever the effective provider says', () => {
    const derivedNeon = { provider: 'Neon', provider_custom: null }
    const derivedTiDB: { provider: string; provider_custom?: string | null } = { provider: 'TiDB' }
    expect(providerPrefill(derivedNeon)).toBe('')
    expect(providerPrefill(derivedTiDB)).toBe('')
    expect(providerPrefill(undefined)).toBe('')
  })
})
