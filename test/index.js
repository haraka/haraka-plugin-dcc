import assert from 'node:assert'
import net from 'node:net'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { makePlugin, makeConnection } from '@haraka/test-fixtures'

const t = {}

beforeEach(() => {
  t.plugin = makePlugin('dcc', { register: false })
})

describe('dcc', () => {
  it('loads', () => {
    assert.ok(t.plugin)
  })
})

describe('load_dcc_ini', () => {
  beforeEach(() => {
    t.plugin = makePlugin('dcc', { register: false })
    t.plugin.load_dcc_ini()
  })

  it('loads dcc.ini from config/dcc.ini', () => {
    assert.ok(t.plugin.cfg.main)
  })

  it('ships with no connection target configured', () => {
    // a path default would mask host/port (the path branch always wins)
    assert.equal(t.plugin.cfg.dccifd.path, undefined)
  })
})

describe('set_connect_opts', () => {
  beforeEach(() => {
    t.plugin = makePlugin('dcc', { register: false })
    t.plugin.cfg = { dccifd: {} }
  })

  it('resolves a unix socket path', () => {
    t.plugin.cfg.dccifd = { path: '/var/dcc/dccifd' }
    t.plugin.set_connect_opts()
    assert.deepEqual(t.plugin.connect_opts, { path: '/var/dcc/dccifd' })
  })

  it('resolves host/port when no path is set', () => {
    t.plugin.cfg.dccifd = { host: '127.0.0.1', port: 1025 }
    t.plugin.set_connect_opts()
    assert.deepEqual(t.plugin.connect_opts, {
      host: '127.0.0.1',
      port: 1025,
    })
  })
})

describe('get_host', () => {
  ;['Unknown', 'NXDOMAIN', 'DNSERROR', undefined].forEach((e) => {
    it(`returns undefined for ${e}`, () => {
      assert.equal(t.plugin.get_host(e), undefined)
    })
  })

  it('returns a hostname', () => {
    assert.equal(t.plugin.get_host('host'), 'host')
  })
})

describe('register', () => {
  it('registers an explicit data_post hook', () => {
    t.plugin = makePlugin('dcc', { register: false })
    t.plugin.register()
    assert.ok(t.plugin.hooks.data_post.includes('dcc_data_post'))
  })
})

describe('parse_dcc', () => {
  beforeEach(() => {
    t.plugin = makePlugin('dcc', { register: false })
    t.connection = makeConnection({ withTxn: true })
  })

  it('parses result, disposition, and headers', () => {
    const parsed = t.plugin.parse_dcc(t.connection, 'A\nA\n\nX-DCC-Foo: bar\n')
    assert.equal(parsed.result, 'A')
    assert.equal(parsed.disposition, 'A')
    assert.deepEqual(parsed.headers, ['X-DCC-Foo: bar'])
  })

  it('adds DCC headers to the transaction', () => {
    t.plugin.parse_dcc(t.connection, 'A\nA\n\nX-DCC-Foo: bar\n')
    assert.match(t.connection.transaction.header.get('X-DCC-Foo'), /bar/)
  })

  it('returns null for a too-short response', () => {
    assert.equal(t.plugin.parse_dcc(t.connection, 'A'), null)
  })

  it('returns null when there is no transaction', () => {
    assert.equal(t.plugin.parse_dcc(makeConnection(), 'A\nA\n'), null)
  })
})

describe('handle_dcc', () => {
  beforeEach(() => {
    t.plugin = makePlugin('dcc', { register: false })
    t.connection = makeConnection({ withTxn: true })
  })

  it('annotates the transaction and returns CONT (no reject)', () => {
    const args = t.plugin.handle_dcc(
      t.connection,
      { result: 'R', disposition: 'R', headers: ['X-DCC-X: y'] },
      '',
    )
    assert.deepEqual(args, [])
    const r = t.connection.transaction.results.get('dcc')
    assert.equal(r.result, 'Reject')
    assert.equal(r.disposition, 'Reject')
    assert.equal(r.training, false)
  })

  it('records training mode', () => {
    t.plugin.handle_dcc(
      t.connection,
      { result: 'A', disposition: 'A', headers: [] },
      ' spam',
    )
    assert.equal(t.connection.transaction.results.get('dcc').training, true)
  })
})

describe('dcc_data_post', () => {
  let server

  const primeTxn = () =>
    new Promise((done) => {
      t.plugin = makePlugin('dcc')
      t.connection = makeConnection({ withTxn: true })
      const txn = t.connection.transaction
      txn.mail_from = { address: 'm@example.com' }
      txn.rcpt_to = [{ address: 'r@example.com' }]
      txn.message_stream.add_line('Subject: hi\r\n')
      txn.message_stream.add_line('\r\n')
      txn.message_stream.add_line('body\r\n')
      txn.message_stream.add_line_end(done)
    })

  const startDccifd = (reply) =>
    new Promise((resolve) => {
      server = net.createServer((s) => {
        s.on('data', () => {})
        s.on('end', () => s.end(reply))
      })
      server.listen(0, '127.0.0.1', () => resolve(server.address().port))
    })

  const run = () =>
    new Promise((resolve) =>
      t.plugin.dcc_data_post((...a) => resolve(a), t.connection),
    )

  afterEach((t, done) => {
    const s = server
    server = null
    if (s && s.listening) return s.close(done)
    done()
  })

  it('annotates the transaction from a dccifd response', async () => {
    await primeTxn()
    const port = await startDccifd('A\nA\n\nX-DCC-Test: yes\n')
    t.plugin.connect_opts = { host: '127.0.0.1', port }
    const args = await run()
    assert.deepEqual(args, [])
    const r = t.connection.transaction.results.get('dcc')
    assert.equal(r.result, 'Accept')
    assert.equal(r.disposition, 'Accept')
  })

  it('continues (CONT) on connection error', async () => {
    await primeTxn()
    t.plugin.connect_opts = { host: '127.0.0.1', port: 1 } // refused
    const args = await run()
    assert.deepEqual(args, [])
  })

  it('CONT when dcc.ini names no dccifd', async () => {
    await primeTxn()
    t.plugin.connect_opts = { host: undefined, port: undefined }
    const args = await run()
    assert.deepEqual(args, [])
  })

  it('leaves no timer behind when dcc.ini names no dccifd', async () => {
    await primeTxn()
    t.plugin.connect_opts = { host: undefined, port: undefined }
    const timers = () =>
      process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    const before = timers()
    await run()
    assert.equal(timers(), before)
  })

  it('CONT when dccifd never answers', async () => {
    await primeTxn()
    const silent = []
    server = net.createServer((s) => silent.push(s))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.plugin.connect_opts = { host: '127.0.0.1', port: server.address().port }
    t.plugin.timeout = 1
    const args = await run()
    for (const s of silent) s.destroy()
    assert.deepEqual(args, [])
  })

  it(
    'CONT when dccifd trickles past the hook timeout',
    { timeout: 5000 },
    async () => {
      await primeTxn()
      const sockets = []
      server = net.createServer((s) => {
        sockets.push(s)
        s.on('error', () => {})
        const timer = setInterval(() => s.write('X'), 100)
        s.on('close', () => clearInterval(timer))
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      t.plugin.connect_opts = { host: '127.0.0.1', port: server.address().port }
      t.plugin.timeout = 1
      const started = Date.now()
      const args = await run()
      for (const s of sockets) s.destroy()
      assert.deepEqual(args, [])
      assert.ok(Date.now() - started < 1000)
    },
  )

  it('CONT when the transaction ends while the request is built', async () => {
    await primeTxn()
    const port = await startDccifd('A\nA\n\n')
    t.plugin.connect_opts = { host: '127.0.0.1', port }
    const txn = t.connection.transaction
    const build = t.plugin.get_request_headers
    t.plugin.get_request_headers = function (...args) {
      const headers = build.apply(this, args)
      t.connection.transaction = null
      return headers
    }
    const errors = []
    t.connection.logerror = (plugin, msg) => errors.push(msg)
    const args = await run()
    assert.deepEqual(args, [])
    assert.deepEqual(errors, [])
    assert.equal(txn.results.get('dcc'), undefined)
  })

  it('decodes a UTF-8 character split across reads', async () => {
    await primeTxn()
    const reply = Buffer.from('A\nA\n\nX-DCC-Test: café\n')
    const cut = reply.indexOf(0xc3) + 1
    // half-open, so the reply can follow the client's end in two writes
    server = net.createServer({ allowHalfOpen: true }, (s) => {
      s.on('data', () => {})
      s.on('end', () => {
        s.write(reply.subarray(0, cut))
        setTimeout(() => s.end(reply.subarray(cut)), 20)
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.plugin.connect_opts = { host: '127.0.0.1', port: server.address().port }
    await run()
    assert.equal(
      t.connection.transaction.header.get_decoded('X-DCC-Test'),
      'café',
    )
  })

  it('leaves a stream that is already piping alone', async () => {
    await primeTxn()
    const port = await startDccifd('A\nA\n\n')
    t.plugin.connect_opts = { host: '127.0.0.1', port }
    const stream = t.connection.transaction.message_stream
    let unpipes = 0
    stream.pipe = () => {
      throw new Error('Cannot pipe while currently piping')
    }
    stream.unpipe = () => unpipes++
    const args = await run()
    assert.deepEqual(args, [])
    assert.equal(unpipes, 0)
  })

  it('CONT immediately when there is no transaction', async () => {
    t.plugin = makePlugin('dcc')
    const connection = makeConnection() // no transaction
    const args = await new Promise((resolve) =>
      t.plugin.dcc_data_post((...a) => resolve(a), connection),
    )
    assert.deepEqual(args, [])
  })
})
