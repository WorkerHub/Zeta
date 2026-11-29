// Regression test for the deploy workflow's "Apply D1 migrations" step, in the same spirit as
// test-deploy-checks.mjs: it reads the step's body out of deploy.yml and asserts the step is wired
// to the right secrets and script, so the workflow cannot drift from the contract without this
// test failing. Nothing here reads a secret value — only key names.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const WORKFLOW_PATH = fileURLToPath(new URL('../workflows/deploy.yml', import.meta.url))
const STEP_NAME = 'Apply D1 migrations'

const workflow = await readFile(WORKFLOW_PATH, 'utf8')
const lines = workflow.split('\n')
const start = lines.findIndex((line) => line.trim() === `- name: ${STEP_NAME}`)
assert.notEqual(start, -1, `deploy.yml has no "${STEP_NAME}" step`)

const startIndent = lines[start].search(/\S/)
const rest = lines.slice(start + 1)
const end = rest.findIndex((line) => {
  const indent = line.search(/\S/)
  return indent !== -1 && indent <= startIndent && line.trim().startsWith('- name:')
})
const body = end === -1 ? rest : rest.slice(0, end)

const declaredSecrets = Object.fromEntries(
  body
    .map((line) => line.match(/^\s+([A-Za-z0-9_]+):\s*\$\{\{ secrets\.([A-Za-z0-9_]+) \}\}\s*$/))
    .filter(Boolean)
    .map(([, name, secret]) => [name, secret])
)

describe(`${STEP_NAME} step`, () => {
  it('injects the account ID, API token and setup secret from the matching repository secrets', () => {
    for (const [name, secret] of Object.entries(declaredSecrets)) {
      assert.equal(secret, name, `env ${name} must read the repository secret of the same name`)
    }
    assert.deepEqual(
      Object.keys(declaredSecrets).sort(),
      ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'SETUP_SECRET'].sort()
    )
  })

  it('runs the apply-migrations script (the single migration caller)', () => {
    assert.ok(
      body.some((line) => /^\s+run:\s*node \.github\/scripts\/apply-migrations\.mjs\s*$/.test(line)),
      'the step must run node .github/scripts/apply-migrations.mjs'
    )
  })
})
