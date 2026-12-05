// dcc client
// http://www.dcc-servers.net/dcc/dcc-tree/dccifd.html

import net from 'node:net'

export function register() {
  this.load_dcc_ini()
  // explicit hook (not magic hook_data_post) so the plugin can be inherited;
  // don't rename. guarded so inheritors don't re-register. haraka/Haraka#3604
  if (this.name === 'dcc') this.register_hook('data_post', 'dcc_data_post')
}

export function load_dcc_ini() {
  this.cfg = this.config.get('dcc.ini', () => {
    this.load_dcc_ini()
  })
  this.set_connect_opts()
}

// Resolve the dccifd connection target once per (re)load, not per message: a
// unix socket `path`, else `host`/`port`. haraka/Haraka#3604
export function set_connect_opts() {
  const c = this.cfg.dccifd ?? {}
  this.connect_opts = c.path ? { path: c.path } : { host: c.host, port: c.port }
}

export function get_host(host) {
  switch (host) {
    case 'Unknown':
    case 'NXDOMAIN':
    case 'DNSERROR':
    case undefined:
      return undefined
    default:
      return host
  }
}

export function should_train(txn) {
  if (txn.notes.training_mode && txn.notes.training_mode === 'spam')
    return ' spam'
  return ''
}

export function human_result(code) {
  switch (code) {
    case 'A':
      return 'Accept'
    case 'G':
      return 'Greylist'
    case 'R':
      return 'Reject'
    case 'S':
      return 'Accept some'
    case 'T':
      return 'Temp fail'
  }
}

export function get_result(c, result) {
  const plugin = this

  // Get result code
  switch (result) {
    case 'A':
    // Accept, fall through
    case 'G':
    // Greylist, fall through
    case 'R':
    // Reject, fall through
    case 'S':
    // Accept for some recipients, fall through
    case 'T':
      // Temporary failure
      break
    default:
      c.logerror(plugin, 'invalid result: ' + result)
      break
  }
  return result
}

export function human_disposition(code) {
  switch (code) {
    case 'A':
      return 'Accept'
    case 'G':
      return 'Greylist/Discard'
    case 'R':
      return 'Reject'
  }
}

export function get_disposition(c, disposition) {
  const plugin = this

  switch (disposition) {
    case 'A': // Deliver the message
    case 'G': // Discard the message during greylist embargo
    case 'R': // Discard the message as spam
      break
    default:
      c.logerror(plugin, 'invalid disposition: ' + disposition)
      break
  }

  return disposition
}

export function get_request_headers(conn, training) {
  const txn = conn.transaction
  const host = this.get_host(conn.remote.host)

  const headers = [
    'header' + training,
    conn.remote.ip + (host ? '\r' + host : ''),
    conn.hello.host,
    txn.mail_from.address,
    txn.rcpt_to
      .map((rcpt) => {
        return rcpt.address
      })
      .join('\r'),
  ].join('\n')

  conn.logdebug(this, 'sending protocol headers: ' + headers)
  return headers + '\n\n'
}

export function get_response_headers(c, rl) {
  // Read headers
  const headers = []
  for (let i = 0; i < rl.length; i++) {
    if (/^\s/.test(rl[i]) && headers.length) {
      // Continuation
      headers[headers.length - 1] += rl[i]
    } else {
      if (rl[i]) headers.push(rl[i])
    }
  }
  c.logdebug(this, 'found ' + headers.length + ' headers')

  for (let h = 0; h < headers.length; h++) {
    const header = headers[h].toString('utf8').trim()
    let match
    if ((match = /^([^: ]+):\s*((?:.|[\r\n])+)/.exec(header))) {
      c.transaction.add_header(match[1], match[2])
    } else {
      c.logerror(this, 'header did not match regexp: ' + header)
    }
  }

  return headers
}

export async function dcc_data_post(next, connection) {
  const txn = connection.transaction
  if (!txn) return next()

  const training = this.should_train(txn)
  let response
  try {
    response = await this.query_dccifd(connection, training)
  } catch (err) {
    connection.logerror(this, err.message)
    return next()
  }

  if (!connection.transaction) return next() // client gone
  const parsed = this.parse_dcc(connection, response)
  if (!parsed) {
    connection.logwarn(this, `invalid response: ${response}`)
    return next()
  }
  connection.logdebug(this, `got response: ${response}`)
  next(...this.handle_dcc(connection, parsed, training))
}

/**
 * Sends the transaction to dccifd.
 * @param {object} connection
 * @param {string} training ' spam' to report the message as spam, else ''
 * @returns {Promise<string>} dccifd's response; '' if the transaction went away
 */
export function query_dccifd(connection, training) {
  const txn = connection.transaction
  return new Promise((resolve, reject) => {
    let response = ''
    let client
    let piping = false

    // A deadline, not an inactivity timeout: a trickling dccifd must not
    // hold the hook past Haraka's own timeout. A second short of it, or
    // half of it when that is shorter.
    const hook_ms = (this.timeout || 30) * 1000
    const timer = setTimeout(
      () => finish(new Error('dccifd timed out')),
      Math.max(hook_ms - 1000, hook_ms / 2),
    )

    const finish = (err) => {
      clearTimeout(timer)
      // unpipe() before destroy(): haraka/message-stream#22. Only our own
      // pipe: if pipe() threw, the stream belongs to someone else.
      if (piping) txn.message_stream.unpipe()
      if (client && !client.destroyed) client.destroy()
      if (err) reject(err)
      else resolve(response)
    }

    const on_connect = () => {
      if (!connection.transaction) return finish()
      connection.logdebug(this, 'connected to dcc')
      client.write(this.get_request_headers(connection, training), (err) => {
        if (err) return // the 'error' handler finishes
        if (!connection.transaction) return finish()
        try {
          // throws if the stream is already being piped
          connection.transaction.message_stream.pipe(client)
          piping = true
        } catch (err) {
          finish(err)
        }
      })
    }

    try {
      client = net.createConnection(this.connect_opts, on_connect)
    } catch (err) {
      // dcc.ini names no dccifd
      return finish(err)
    }
    client.setEncoding('utf8')
    client.on('error', finish)
    client.on('data', (chunk) => {
      response += chunk
    })
    client.on('end', () => finish())
  })
}

// parse a raw dccifd response into { result, disposition, headers }
// reusable by inheriting plugins, see haraka/Haraka#3604
export function parse_dcc(connection, raw) {
  if (!connection.transaction) return null
  const rl = String(raw).split('\n')
  if (rl.length < 2) return null
  const result = this.get_result(connection, rl.shift())
  const disposition = this.get_disposition(connection, rl.shift())
  const headers = this.get_response_headers(connection, rl)
  return { result, disposition, headers }
}

// annotate the transaction with a parsed DCC result. I/O-free, reusable by
// inheriting plugins, see haraka/Haraka#3604
export function handle_dcc(connection, parsed, training) {
  if (!connection.transaction || !parsed) return []
  connection.transaction.results.add(this, {
    training: training ? true : false,
    result: this.human_result(parsed.result),
    disposition: this.human_disposition(parsed.disposition),
    headers: parsed.headers,
  })
  connection.loginfo(
    this,
    `training=${training ? 'Y' : 'N'} result=${parsed.result} ` +
      `disposition=${parsed.disposition} headers=${parsed.headers.length}`,
  )
  return []
}
