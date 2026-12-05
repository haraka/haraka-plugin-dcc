import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)

describe('package entry', () => {
  it('import() exposes the plugin', async () => {
    const plugin = await import('haraka-plugin-dcc')
    assert.equal(typeof plugin.register, 'function')
    assert.equal(typeof plugin.dcc_data_post, 'function')
    assert.equal(typeof plugin.parse_dcc, 'function')
  })

  it('require() returns the same module, as plugin loaders do', async () => {
    const plugin = require('haraka-plugin-dcc')
    const esm = await import('haraka-plugin-dcc')
    assert.equal(plugin.parse_dcc, esm.parse_dcc)
  })

  it('rejects deep imports', async () => {
    await assert.rejects(import('haraka-plugin-dcc/config/dcc.ini'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    })
  })
})
