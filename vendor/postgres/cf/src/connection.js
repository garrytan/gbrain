import { Buffer } from 'node:buffer'
import { setImmediate, clearImmediate } from '../polyfills.js'
import { net } from '../polyfills.js'
import { tls } from '../polyfills.js'
import { crypto } from '../polyfills.js'
import Stream from 'node:stream'
import { performance } from '../polyfills.js'

import { stringify, handleValue, arrayParser, arraySerializer } from './types.js'
import { Errors, PostgresError, markOfDatabase } from './errors.js'
import Result from './result.js'
import Queue from './queue.js'
import { Query, CLOSE } from './query.js'
import b from './bytes.js'

export default Connection

let uid = 1

const Sync = b().S().end()
    , Flush = b().H().end()
    , SSLRequest = b().i32(8).i32(80877103).end(8)
    , ExecuteUnnamed = Buffer.concat([b().E().str(b.N).i32(0).end(), Sync])
    , DescribeUnnamed = b().D().str('S').str(b.N).end()
    , Unbuildable = b().Q().str('postgres.js: query could not be built' + b.N).end()
    , noop = () => { /* noop */ }

const retryRoutines = new Set([
  'FetchPreparedStatement',
  'RevalidateCachedQuery',
  'transformAssignedExpr'
])

// GBrain (GST-2260): a statement whose result type changed (another session added, renamed or dropped a column of a
// table it reads with SELECT * or RETURNING *) fails on every connection that prepared it. Stock postgres.js forgets it
// only on the connection that failed, so each pooled connection failed once, and inside a transaction the caller saw
// the failure. The first one in the process starts a new plan generation: each connection drops its prepared
// statements before it builds its next query, and prepares them again. Only a statement this connection had cached
// in the current generation starts one: not one already in flight when another connection started it, and not a
// fresh statement that fails this way (a pooler mapping it onto an older server-side statement), which preparing
// again cannot heal.
let planGeneration = 0

const errorFields = {
  83  : 'severity_local',    // S
  86  : 'severity',          // V
  67  : 'code',              // C
  77  : 'message',           // M
  68  : 'detail',            // D
  72  : 'hint',              // H
  80  : 'position',          // P
  112 : 'internal_position', // p
  113 : 'internal_query',    // q
  87  : 'where',             // W
  115 : 'schema_name',       // s
  116 : 'table_name',        // t
  99  : 'column_name',       // c
  100 : 'data type_name',    // d
  110 : 'constraint_name',   // n
  70  : 'file',              // F
  76  : 'line',              // L
  82  : 'routine'            // R
}

function Connection(options, queues = {}, { onopen = noop, onend = noop, onclose = noop, onstuck = noop, ondesync = noop, onunreachable = noop, onunsent = noop, onlive = noop, onanswered = noop } = {}) {
  const {
    sslnegotiation,
    ssl,
    ssl_min_protocol_version,
    sslrootcert_pem,
    channel_binding,
    allow_md5_auth,
    max,
    user,
    host,
    port,
    database,
    parsers,
    transform,
    onnotice,
    onnotify,
    onparameter,
    max_pipeline,
    transaction_pipeline,
    keep_alive,
    backoff,
    target_session_attrs
  } = options

  const sent = Queue()
      , id = uid++
      , backend = { pid: null, secret: null }
      , idleTimer = timer(end, options.idle_timeout)
      , lifeTimer = timer(end, options.max_lifetime)
      , connectTimer = timer(connectTimedOut, options.connect_timeout)
      , inflightTimer = budgetTimer('idle')
      , ageTimer = budgetTimer('age')
      , silenceTimer = timer(silent, options.silence_timeout)

  let socket = null
    , cancelMessage
    , cancelResolve
    , cancelReject
    , cancelError
    , errorResponse = null
    , result = new Result()
    , incoming = Buffer.alloc(0)
    , needsTypes = options.fetch_types
    , backendParameters = {}
    , statements = {}
    , statementId = Math.random().toString(36).slice(2)
    , statementCount = 1
    , statementGeneration = planGeneration
    , closedTime = 0
    , remaining = 0
    , hostIndex = 0
    , retries = 0
    , length = 0
    , delay = 0
    , rows = 0
    , scram = null
    , hostSsl = ssl
    , nextWriteTimer = null
    , lastWritten = null
    , lastExecuted = null
    , deferredRetries = []
    , terminated = false
    , incomings = null
    , results = null
    , initial = null
    , ending = null
    , stream = null
    , chunk = null
    , ended = null
    , query = null
    , queryStart = 0
    , sentAlone = false
    , startupAt = 0
    , dialedAt = 0
    , unreachable = null
    , received = 0
    , localBudget = undefined
    , sessionBudget = undefined
    , recovering = null
    , recoveryTold = false
    , final = null
    , inTransactionAfterSent = false

  const connection = {
    queue: queues.closed,
    idleTimer,
    inflightSince: 0,
    inflightCap: 0,
    // GBrain (#13838): a started session on an open socket.
    live: false,
    // GBrain (#12134): how many statements wait behind the current one, read by the pool to pick where the next one goes.
    get waiting() { return sent.length },
    connect(query, now) {
      initial = query
      retries = 0
      dialedAt = performance.now()
      now && (delay = 0)
      reconnect()
    },
    terminate,
    execute,
    cancel,
    end,
    count: 0,
    id,
    // GBrain: the pid the server sent this connection in BackendKeyData at startup (null before it), read by sql.backend_pids.
    get backend_pid() { return backend.pid }
  }

  queues.closed && queues.closed.push(connection)

  return connection

  async function createSocket() {
    let x
    try {
      x = options.socket
        ? (await Promise.resolve(options.socket(options)))
        : new net.Socket()
    } catch (e) {
      error(e)
      return
    }
    x.on('error', error)
    x.on('close', closed)
    x.on('drain', drain)
    return x
  }

  async function cancel({ pid, secret }, resolve, reject) {
    cancelResolve = resolve
    cancelReject = reject
    try {
      cancelMessage = b().i32(16).i32(80877102).i32(pid).i32(secret).end(16)
      await connect()
      if (!socket)
        reject(cancelError || Errors.connection('CONNECTION_CLOSED', options))
    } catch (error) {
      reject(error)
    }
  }

  function execute(q) {
    if (terminated)
      return queryError(q, Errors.connection('CONNECTION_DESTROYED', options))

    if (stream)
      return queryError(q, Errors.generic('COPY_IN_PROGRESS', 'You cannot execute queries during copy'))

    if (q.cancelled)
      return

    let mayPipeline = !q.options.onexecute
    try {
      q.state = backend
      query
        ? sent.push(q)
        : (query = q, query.active = true, armInflight(), sentAlone = true)

      build(q)
      mayPipeline = mayPipeline || q.options.onexecute(connection)
      noteBudget(q)
      noteTransaction(q)
      lastWritten = q
      lastExecuted = { string: q.string, strings: q.strings }
      q.onsent && q.onsent()
      return write(toBuffer(q))
        && !q.describeFirst
        && !q.cursorFn
        && sent.length < pipelineLimit()
        && mayPipeline
    } catch (error) {
      // GBrain (#6383), the approach of porsager/postgres#1236: q already has its place in the queue of
      // queries awaiting an answer, but nothing of it was written. The stock catch rejected the connection's
      // current query with q's error and left q waiting, so every later answer went to the wrong query.
      // Send a query the server is sure to refuse in q's place: q gets an answer of its own, every later
      // answer stays with its query, and a transaction q was part of is aborted instead of committing
      // without it. q is then rejected with its own error, as a retried query is (ReadyForQuery). It is no
      // longer described first or a cursor, since either would make the server's error send a Sync of its
      // own and shift the next answer.
      q.retried = error
      q.describeFirst = false
      q.cursorFn = null
      // GBrain (#6543): the stock `return true` let the pool route more statements behind q whatever max_pipeline and
      // onexecute said, so a pool built not to pipeline (a transaction-mode pooler) pipelined after every build failure.
      // onexecute (a transaction's begin) ran only if q built; a begin that failed to build is never pipelined behind.
      options.onbuilderror && reportBuildError(q, error)
      return write(Unbuildable)
        && sent.length < max_pipeline
        && mayPipeline
    }
  }

  // GBrain (#6930): a transaction-mode pooler cannot carry statements pipelined across a transaction boundary (#6543,
  // max_pipeline 0), but it pins one server connection from BEGIN until the transaction ends. So on a connection its
  // owner holds (sql.begin, sql.reserve) a statement may follow others still in flight when every one of them leaves the
  // connection inside a transaction: the last ReadyForQuery said T or E, or an in-flight statement began one, and none
  // since may end it (COMMIT, ROLLBACK, END, ABORT, PREPARE TRANSACTION). Nothing is ever sent behind a statement that
  // may end a transaction, so the next owner's statements never reach the server connection this one held.
  function noteTransaction(q) {
    const control = transactionControl(q.string || '')
    control === 'end'
      ? inTransactionAfterSent = false
      : control === 'begin'
        ? inTransactionAfterSent = true
        : q === query && (inTransactionAfterSent = connection.status === 84 || connection.status === 69)
  }

  function pipelineLimit() {
    return transaction_pipeline > max_pipeline && inTransactionAfterSent && connection.reserved
      ? transaction_pipeline
      : max_pipeline
  }

  function reportBuildError(q, error) {
    try {
      options.onbuilderror(error && error.code ? error.code : 'BUILD_FAILED', statementText(q), error && error.parameter)
    } catch (_) {}
  }

  // GBrain (#6930): 'begin' when the text opens a transaction, 'end' when any statement in it may end one.
  function transactionControl(text) {
    let control = null
    for (const part of text.replace(/^(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*/, '').split(';')) {
      const statement = part.replace(/^(?:\s|\/\*[\s\S]*?\*\/|--[^\n]*(?:\n|$))*/, '')
      if (/^(?:commit|end|abort|rollback(?!\s+to\b)|prepare\s+transaction)\b/i.test(statement))
        return 'end'
      if (/^(?:begin|start\s+transaction)\b/i.test(statement))
        control = 'begin'
    }
    return control
  }

  // The statement's text with $n placeholders, never its parameter values.
  function statementText(q) {
    const strings = Array.isArray(q.strings) ? q.strings : [String(q.strings)]
    return String(q.string || strings.reduce((a, s, i) => a + '$' + i + s)).replace(/\s+/g, ' ').trim().slice(0, 200)
  }

  // GBrain (#6383): the head statement's clock. It starts when a statement becomes the head, restarts on every
  // byte the server sends and stops at ReadyForQuery. A statement that outlives options.inflight_timeout with
  // nothing coming back (a desynced connection, a pooler that swallowed a CancelRequest, a dead peer) has no
  // server-side timeout left to save it: the connection is retired instead of holding its queue forever.
  //
  // GBrain (#6543 A4): a second clock, `ageTimer`, is not restarted by received bytes, so a statement that keeps
  // streaming (or keeps receiving notices) past its budget is retired too (`reason: 'age'`; `'idle'` when nothing came
  // back). Both budgets are derived per statement from the statement_timeout the operation itself declared on this
  // connection (`SET [LOCAL] statement_timeout`, `set_config('statement_timeout', ...)`, tracked client-side so it
  // holds behind a transaction-mode pooler that never applies it): max(the pool's budget, the declared timeout) plus
  // `inflight_grace`, and none at all for a declared timeout of 0 (an index build, a bulk copy).
  function armInflight() {
    queryStart = connection.inflightSince = performance.now()
    sentAlone = false
    received = 0
    query.inflightCaps || (query.inflightCaps = inflightCaps())
    connection.inflightCap = query.inflightCaps.age
    inflightTimer.start()
    ageTimer.start()
    silenceTimer.start()
  }

  // GBrain (#13838): a statement has been answered with nothing for silence_timeout seconds. It may be slow, or the server
  // may be gone without a word (a network cut, a pooler that hangs), which only shows when nothing answers a new
  // connection either. Then the connection is given up now, not when the in-flight budget ends. A statement whose operation
  // declared a longer statement_timeout, or none, keeps its budget. Asked again every silence_timeout while it stays silent.
  async function silent() {
    const asked = query
        , since = received
        , { host, port } = socket || {}
        , declared = localBudget !== undefined ? localBudget : sessionBudget
    if (!asked || !port || options.socket || declared === 0 || declared > options.inflight_timeout * 1000)
      return
    const answers = await answering(host, port)
    if (query !== asked || received !== since || !socket)
      return
    if (answers)
      return silenceTimer.start()
    onunreachable(Errors.connection('CONNECT_TIMEOUT', options, socket))
    inflightTimedOut('unreachable')
  }

  // GBrain (#12134): the quickest answer this pool ever got, to a connection's startup or to a statement sent on an idle
  // one. That is never less than the network round trip, and a statement that has run no longer is only far away.
  function noteRoundTrip(ms) {
    options.shared.roundTrip = Math.min(options.shared.roundTrip || Infinity, ms)
  }

  function budgetTimer(kind) {
    let handle = null
    return {
      cancel() {
        handle && (clearTimeout(handle), handle = null)
      },
      start() {
        handle && clearTimeout(handle)
        const ms = query && query.inflightCaps ? query.inflightCaps[kind] : 0
        handle = ms ? setTimeout(() => (handle = null, inflightTimedOut(kind)), ms) : null
      }
    }
  }

  function inflightCaps() {
    const declared = localBudget !== undefined ? localBudget : sessionBudget
    if (declared === 0)
      return { idle: 0, age: 0 }
    const raised = declared === undefined ? 0 : declared + (options.inflight_grace || 0) * 1000
    return {
      idle: options.inflight_timeout ? Math.max(options.inflight_timeout * 1000, raised) : 0,
      age: options.inflight_max ? Math.max(options.inflight_max * 1000, raised) : 0
    }
  }

  // The statement_timeout changes a statement makes on this connection; a later statement is budgeted by them.
  function noteBudget(q) {
    const text = q.string || ''
    if (localBudget === undefined && sessionBudget === undefined && !/statement_timeout/i.test(text))
      return
    for (const change of statementTimeoutChanges(text, q.parameters)) {
      change.kind === 'end'
        ? localBudget = undefined
        : change.kind === 'reset'
          ? localBudget = sessionBudget = undefined
          : change.kind === 'set' && (change.local ? localBudget = change.ms : (sessionBudget = change.ms, localBudget = undefined))
    }
    q.inflightCaps = inflightCaps()
    if (q === query) {
      connection.inflightCap = q.inflightCaps.age
      inflightTimer.start()
      ageTimer.start()
    }
  }

  function inflightTimedOut(kind = 'idle') {
    if (!query)
      return
    inflightTimer.cancel()
    ageTimer.cancel()
    silenceTimer.cancel()
    const reason = kind === 'age' && received > 0 ? 'age' : 'idle'
    const stuck = { age_ms: Math.round(performance.now() - queryStart), queued: sent.length, statement: statementText(query), reason, budget_ms: query.inflightCaps ? query.inflightCaps[kind] : 0 }
    if (kind === 'unreachable')
      stuck.reason = kind, stuck.budget_ms = options.silence_timeout * 1000
    const s = socket
    recovering = recovering || 'stuck'
    error(Errors.connection('CONNECTION_STUCK', options, socket))
    query = null
    connection.inflightSince = 0
    onstuck(connection, stuck)
    terminate()
    if (s && !s.destroyed) {
      const t = setTimeout(() => s.destroyed || s.destroy(), 1000)
      t.unref && t.unref()
    }
  }

  function toBuffer(q) {
    if (q.parameters.length >= 65534)
      throw Errors.generic('MAX_PARAMETERS_EXCEEDED', 'Max number of parameters (65534) exceeded')

    return q.options.simple
      ? b().Q().str(q.statement.string + b.N).end()
      : q.describeFirst
        ? Buffer.concat([describe(q), Flush])
        : q.prepare
          ? q.prepared
            ? prepared(q)
            : Buffer.concat([describe(q), prepared(q)])
          : unnamed(q)
  }

  function describe(q) {
    return Buffer.concat([
      Parse(q.statement.string, q.parameters, q.statement.types, q.statement.name),
      Describe('S', q.statement.name)
    ])
  }

  function prepared(q) {
    return Buffer.concat([
      Bind(q.parameters, q.statement.types, q.statement.name, q.cursorName),
      q.cursorFn
        ? Execute('', q.cursorRows)
        : ExecuteUnnamed
    ])
  }

  function unnamed(q) {
    return Buffer.concat([
      Parse(q.statement.string, q.parameters, q.statement.types),
      DescribeUnnamed,
      prepared(q)
    ])
  }

  function build(q) {
    const parameters = []
        , types = []

    const string = stringify(q, q.strings[0], q.args[0], parameters, types, options)

    !q.tagged && q.args.forEach(x => handleValue(x, parameters, types, options))

    q.prepare = options.prepare && ('prepare' in q.options ? q.options.prepare : true)
    q.string = string
    q.signature = q.prepare && types + string
    statementGeneration !== planGeneration && (statements = {}, statementGeneration = planGeneration)
    q.generation = statementGeneration
    q.onlyDescribe && (delete statements[q.signature])
    q.parameters = q.parameters || parameters
    q.prepared = q.prepare && q.signature in statements
    // GBrain: a statement this pool already described on another connection reuses its parameter
    // types, so it is parsed, described and executed in one pipelined message group (no describe first).
    q.typesKey = options.shared_types && parameters.length && !q.onlyDescribe ? types + string : null
    const shared = !q.prepared && q.typesKey && options.shared_types.get(q.typesKey)
    q.sharedTypes = !!shared
    q.describeFirst = q.onlyDescribe || (parameters.length && !q.prepared && !shared)
    q.statement = q.prepared
      ? statements[q.signature]
      : { string, types: shared ? shared.slice() : types, name: q.prepare ? statementId + statementCount++ : '' }

    typeof options.debug === 'function' && options.debug(id, string, parameters, types)
  }

  function write(x, fn) {
    chunk = chunk ? Buffer.concat([chunk, x]) : Buffer.from(x)
    if (fn || chunk.length >= 1024)
      return nextWrite(fn)
    nextWriteTimer === null && (nextWriteTimer = setImmediate(nextWrite))
    return true
  }

  function nextWrite(fn) {
    const x = socket.write(chunk, fn)
    nextWriteTimer !== null && clearImmediate(nextWriteTimer)
    chunk = nextWriteTimer = null
    return x
  }

  function connectTimedOut() {
    errored(Errors.connection('CONNECT_TIMEOUT', options, socket))
    socket.destroy()
  }

  async function secure() {
    if (sslnegotiation !== 'direct') {
      write(SSLRequest)
      const reply = await new Promise(r => socket.once('data', x => r(x.length === 1 ? x[0] : null)))
      if (reply === 78 && hostSsl === 'prefer')
        return connected()
      if (reply !== 83) {
        error(Errors.generic('SSL_REFUSED', 'The server does not support SSL connections'))
        socket.destroy()
        return
      }
    }

    const host = socket.host
    const tlsOptions = {
      socket,
      servername: net.isIP(host) ? undefined : host,
      minVersion: ssl_min_protocol_version || 'TLSv1.3'
    }

    if (sslnegotiation === 'direct')
      tlsOptions.ALPNProtocols = ['postgresql']

    if (hostSsl && typeof hostSsl === 'object') {
      Object.assign(tlsOptions, hostSsl)
      tlsOptions.minVersion ??= ssl_min_protocol_version || 'TLSv1.3'
      if (tlsOptions.rejectUnauthorized !== false && !tlsOptions.checkServerIdentity && net.isIP(host) && typeof tls.checkServerIdentity === 'function')
        tlsOptions.checkServerIdentity = (_, cert) => tls.checkServerIdentity(host, cert)
    } else if (hostSsl === 'verify-ca' || ['require', 'allow', 'prefer'].includes(hostSsl)) {
      tlsOptions.rejectUnauthorized = hostSsl === 'verify-ca' || !!sslrootcert_pem
      if (tlsOptions.rejectUnauthorized)
        tlsOptions.checkServerIdentity = noop
    } else {
      tlsOptions.rejectUnauthorized = true
      if (net.isIP(host) && typeof tls.checkServerIdentity === 'function')
        tlsOptions.checkServerIdentity = (_, cert) => tls.checkServerIdentity(host, cert)
    }
    if (sslrootcert_pem && !tlsOptions.ca) tlsOptions.ca = sslrootcert_pem

    socket.removeAllListeners()
    try {
      socket = tls.connect(tlsOptions)
    } catch (err) {
      socket.on('close', closed)
      error(err)
      socket.destroy()
      return
    }
    socket.on('secureConnect', connected)
    socket.on('error', error)
    socket.on('close', closed)
    socket.on('drain', drain)
  }

  /* c8 ignore next 3 */
  function drain() {
    !query && !connection.reserved && onopen(connection)
  }

  function data(x) {
    query && (received += x.length, inflightTimer.start())
    query && silenceTimer.start()
    if (incomings) {
      incomings.push(x)
      remaining -= x.length
      if (remaining > 0)
        return
    }

    incoming = incomings
      ? Buffer.concat(incomings, length - remaining)
      : incoming.length === 0
        ? x
        : Buffer.concat([incoming, x], incoming.length + x.length)

    while (incoming.length > 4) {
      length = incoming.readUInt32BE(1)
      if (length >= incoming.length) {
        remaining = length - incoming.length
        incomings = [incoming]
        break
      }

      try {
        handle(incoming.subarray(0, length + 1))
        if (!socket || socket.destroyed) return
      } catch (e) {
        query && (query.cursorFn || query.describeFirst) && write(Sync)
        errored(e)
      }
      incoming = incoming.subarray(length + 1)
      remaining = 0
      incomings = null
    }

    if (incoming.length === 0)
      incoming = Buffer.alloc(0)
  }

  async function connect() {
    scram = null
    terminated = false
    backendParameters = {}
    socket || (socket = await createSocket())

    if (!socket)
      return

    connectTimer.start()

    const targetHost = options.path || host[hostIndex]
    try {
      hostSsl = typeof options.ssl_for_host === 'function' ? options.ssl_for_host(targetHost) : ssl
    } catch (err) {
      error(err)
      socket.destroy()
      return
    }

    if (options.socket)
      return hostSsl ? secure() : connected()

    socket.on('connect', hostSsl ? secure : connected)

    if (options.path)
      return socket.connect(options.path)

    socket.ssl = hostSsl
    socket.connect(port[hostIndex], host[hostIndex])
    socket.host = host[hostIndex]
    socket.port = port[hostIndex]

    hostIndex = (hostIndex + 1) % port.length
  }

  function reconnect() {
    setTimeout(connect, closedTime ? Math.max(0, closedTime + delay - performance.now()) : 0)
  }

  function connected() {
    try {
      statements = {}
      needsTypes = options.fetch_types
      inTransactionAfterSent = false
      statementId = Math.random().toString(36).slice(2)
      statementCount = 1
      lifeTimer.start()
      socket.on('data', data)
      keep_alive && socket.setKeepAlive && socket.setKeepAlive(true, 1000 * keep_alive)
      startupAt = performance.now()
      const s = StartupMessage()
      write(s)
    } catch (err) {
      error(err)
    }
  }

  function error(err) {
    markOfDatabase(err)
    if (cancelMessage)
      cancelError = err
    if (connection.queue === queues.connecting && options.host[retries + 1])
      return

    errored(err)
    while (sent.length)
      queryError(sent.shift(), err)
    while (deferredRetries.length)
      queryError(deferredRetries.shift(), err)
  }

  function errored(err) {
    markOfDatabase(err)
    if (cancelMessage)
      cancelError = err
    stream && (stream.destroy(err), stream = null)
    query && queryError(query, err)
    initial && recovering && recoveryFailed(err)
    // GBrain (#13838): a dial that got no answer, or that the server is still starting (57P03). A server that refuses it
    // with another error was reached.
    if (initial && !terminated)
      err instanceof PostgresError && err.code !== '57P03' ? onanswered() : unreachable = err
    initial && (unreachable && onunsent(initial) || queryError(initial, err), initial = null)
  }

  // GBrain (#6543 A6): a connection retired by an incident (stuck, desync, closed under statements) that completes a
  // new startup is `recovered`; one whose reconnect fails is `recovery_failed` (it stays marked until one succeeds).
  // GBrain (#13838): once per incident, as statements that wait through an outage dial again and again.
  function recoveryFailed(err) {
    if (recoveryTold)
      return
    recoveryTold = true
    try {
      options.onrecoveryfailed && options.onrecoveryfailed({ connection: id, cause: recovering, code: String(err && err.code || 'CONNECTION_ERROR') })
    } catch (_) {}
  }

  function queryError(query, err) {
    if (query.reserve)
      return query.reject(err)

    if (!err || typeof err !== 'object')
      err = new Error(err)

    'query' in err || 'parameters' in err || Object.defineProperties(err, {
      stack: { value: err.stack + query.origin.replace(/.*\n/, '\n'), enumerable: options.debug },
      query: { value: query.string, enumerable: options.debug },
      parameters: { value: query.parameters, enumerable: options.debug },
      args: { value: query.args, enumerable: options.debug },
      types: { value: query.statement && query.statement.types, enumerable: options.debug }
    })
    query.reject(err)
  }

  function end() {
    return ending || (
      !connection.reserved && onend(connection),
      !connection.reserved && !initial && !query && sent.length === 0
        ? (terminate(), new Promise(r => socket && socket.readyState !== 'closed' ? socket.once('close', r) : r()))
        : ending = new Promise(r => ended = r)
    )
  }

  function terminate() {
    terminated = true
    if (stream || query || initial || sent.length)
      error(Errors.connection('CONNECTION_DESTROYED', options))

    clearImmediate(nextWriteTimer)
    if (socket) {
      socket.removeListener('data', data)
      socket.removeListener('connect', connected)
      // GBrain (#8155 follow-up): a peer that never answers the Terminate never sends the FIN that closes the socket, and
      // the pool counts the connection as open until it closes. Destroy it once the grace for a clean close has passed.
      if (socket.readyState === 'open') {
        const closing = socket
        closing.end(b().X().end())
        const grace = setTimeout(() => closing.destroyed || closing.destroy(), 2000)
        grace && grace.unref && grace.unref()
      }
    }
    ended && (ended(), ending = ended = null)
  }

  async function closed(hadError) {
    connection.live = false
    scram = null
    incoming = Buffer.alloc(0)
    remaining = 0
    incomings = null
    lastWritten = null
    clearImmediate(nextWriteTimer)
    // GBrain (#6355): bytes still waiting for the cleared immediate belonged to this socket. Left in place, the next
    // connection's StartupMessage is appended to them and never scheduled for writing (the timer handle is not
    // null), so the connection sits open until CONNECT_TIMEOUT and every statement bound to it fails.
    chunk = nextWriteTimer = null
    socket.removeListener('data', data)
    socket.removeListener('connect', connected)
    idleTimer.cancel()
    lifeTimer.cancel()
    connectTimer.cancel()
    inflightTimer.cancel()
    ageTimer.cancel()
    silenceTimer.cancel()
    connection.inflightSince = connection.inflightCap = 0
    localBudget = sessionBudget = undefined

    socket.removeAllListeners()
    socket = null

    if (cancelMessage)
      return cancelError || hadError
        ? cancelReject(cancelError || Errors.connection('CONNECTION_CLOSED', options))
        : cancelResolve()

    if (initial) {
      // GBrain (#6355): a connection that died during startup (its backend terminated under the array-types fetch)
      // leaves that internal query and the error it saw behind. The fresh connection must not deliver the stale
      // error to the caller's query at its first ReadyForQuery, and the internal query settles here instead of
      // rejecting with nobody to hear it.
      query && query !== initial && queryError(query, Errors.connection('CONNECTION_CLOSED', options, socket))
      query = results = errorResponse = null
      retries++
      // GBrain (#13838): something accepts connections and closes each one (a proxy whose server is gone). Stock dialed on
      // without an end, and the statement never got an answer.
      if (performance.now() - dialedAt < (options.connect_timeout || 30) * 1000 && retries < Math.max(3, options.host.length + 1))
        return delay = 100 * retries, closedTime = performance.now(), reconnect()
      errored(Errors.connection('CONNECTION_CLOSED', options))
    }

    // GBrain (#6543 A6): a socket that closed under statements is a recovery the next completed startup reports.
    ;(query || sent.length) && (recovering = recovering || 'closed')
    // GBRA-133: a socket error rejects the statements in flight, but their rejection handlers run before 'close' and may
    // issue more on this connection (a transaction's settings restore in its finally). Skipped on hadError, those stayed
    // queued: the next socket's startup ReadyForQuery made one the current statement without ever sending it, so it hung
    // until the in-flight watchdog (330 s) and the reservation waiting for that startup never got its connection.
    ;(query || sent.length || deferredRetries.length) && error(Errors.connection('CONNECTION_CLOSED', options, socket))
    // GBrain (#6543): the dead socket's ErrorResponse (a FATAL 57P01, a pooler's XX000) and its partial result belonged
    // to statements that just failed. Left in place, the replacement connection's startup ReadyForQuery handed that
    // error to its first statement, and a stale row count left holes at the start of the next result.
    query = errorResponse = results = null
    result = new Result()
    rows = 0
    closedTime = performance.now()
    hadError && options.shared.retries++
    delay = (typeof backoff === 'function' ? backoff(options.shared.retries) : backoff) * 1000
    const failed = unreachable
    unreachable = null
    onclose(connection, Errors.connection('CONNECTION_CLOSED', options, socket), failed)
  }

  /* Handlers */
  function handle(xs, x = xs[0]) {
    if (!query && !initial && !stream && answersStatement(xs, x)) {
      desynced(x)
      return
    }
    (
      x === 68 ? DataRow :                   // D
      x === 100 ? CopyData :                 // d
      x === 65 ? NotificationResponse :      // A
      x === 83 ? ParameterStatus :           // S
      x === 90 ? ReadyForQuery :             // Z
      x === 67 ? CommandComplete :           // C
      x === 50 ? BindComplete :              // 2
      x === 49 ? ParseComplete :             // 1
      x === 116 ? ParameterDescription :     // t
      x === 84 ? RowDescription :            // T
      x === 82 ? Authentication :            // R
      x === 110 ? NoData :                   // n
      x === 75 ? BackendKeyData :            // K
      x === 69 ? ErrorResponse :             // E
      x === 115 ? PortalSuspended :          // s
      x === 51 ? CloseComplete :             // 3
      x === 71 ? CopyInResponse :            // G
      x === 78 ? NoticeResponse :            // N
      x === 72 ? CopyOutResponse :           // H
      x === 99 ? CopyDone :                  // c
      x === 73 ? EmptyQueryResponse :        // I
      x === 86 ? FunctionCallResponse :      // V
      x === 118 ? NegotiateProtocolVersion : // v
      x === 87 ? CopyBothResponse :          // W
      /* c8 ignore next */
      UnknownMessage
    )(xs)
  }

  // GBrain: a message that answers a statement (its columns, rows, completion, parse/bind acknowledgements or a
  // statement error) arriving when no statement is waiting for one means the client and the server no longer
  // agree on which answer belongs to which statement: every later answer on this connection would be read for
  // the wrong query. The connection is retired and everything queued on it fails with CONNECTION_DESYNC.
  // Notices, parameter changes, notifications, ReadyForQuery and a FATAL/PANIC error legitimately arrive
  // without a statement and pass through.
  function answersStatement(xs, x) {
    if (x === 84 || x === 68 || x === 67 || x === 73 || x === 49 || x === 50 || x === 116 || x === 110)
      return true
    if (x !== 69)
      return false
    const fields = parseError(xs)
    const severity = fields.severity || fields.severity_local
    return severity !== 'FATAL' && severity !== 'PANIC'
  }

  function desynced(x) {
    const s = socket
    const info = { message: String.fromCharCode(x), connection: id, statement: lastExecuted ? statementText(lastExecuted) : '' }
    recovering = recovering || 'desync'
    error(Errors.connection('CONNECTION_DESYNC', options, socket))
    inflightTimer.cancel()
    ageTimer.cancel()
    silenceTimer.cancel()
    query = null
    connection.inflightSince = connection.inflightCap = 0
    ondesync(connection, info)
    terminate()
    if (s && !s.destroyed) {
      const t = setTimeout(() => s.destroyed || s.destroy(), 1000)
      t.unref && t.unref()
    }
  }

  function DataRow(x) {
    let index = 7
    let length
    let column
    let value

    const row = query.isRaw ? new Array(query.statement.columns.length) : {}
    for (let i = 0; i < query.statement.columns.length; i++) {
      column = query.statement.columns[i]
      length = x.readInt32BE(index)
      index += 4

      value = length === -1
        ? null
        : query.isRaw === true
          ? x.subarray(index, index += length)
          : column.parser === undefined
            ? x.toString('utf8', index, index += length)
            : column.parser.array === true
              ? column.parser(x.toString('utf8', index + 1, index += length))
              : column.parser(x.toString('utf8', index, index += length))

      query.isRaw
        ? (row[i] = query.isRaw === true
          ? value
          : transform.value.from ? transform.value.from(value, column) : value)
        : (row[column.name] = transform.value.from ? transform.value.from(value, column) : value)
    }

    query.forEachFn
      ? query.forEachFn(transform.row.from ? transform.row.from(row) : row, result)
      : (result[rows++] = transform.row.from ? transform.row.from(row) : row)
  }

  function ParameterStatus(x) {
    const [k, v] = x.toString('utf8', 5, x.length - 1).split(b.N)
    backendParameters[k] = v
    if (options.parameters[k] !== v) {
      options.parameters[k] = v
      onparameter && onparameter(k, v)
    }
  }

  function ReadyForQuery(x) {
    if (initial && (channel_binding === 'require' || scram) && !authenticationComplete())
      return
    connection.status = x[5]
    query && query === lastWritten && (lastWritten = null)
    connection.inflightSince = connection.inflightCap = 0
    // A transaction that ended takes its SET LOCAL statement_timeout with it.
    x[5] === 73 && !sent.length && (localBudget = undefined)
    if (query) {
      options.shared.completed++
      sentAlone && noteRoundTrip(performance.now() - queryStart)
      if (errorResponse) {
        // GBrain: a failed statement describes again next time instead of trusting shared parameter types.
        query.sharedTypes && options.shared_types.delete(query.typesKey)
        query.prepared && query.generation === planGeneration && errorResponse.routine === 'RevalidateCachedQuery' && planGeneration++
        query.retried
          ? errored(query.retried)
          : query.prepared && retryRoutines.has(errorResponse.routine) && !query.cancelled
            ? retry(query, errorResponse)
            : errored(errorResponse)
      } else if (query.cancelled) {
        // GBrain: a query cancelled while it waited behind another one on this connection still gets the
        // server's answer to it; that answer is consumed here and the query rejects as cancelled.
        query.reject(Errors.generic('57014', 'canceling statement due to user request'))
      } else {
        query.resolve(results || result)
      }
    } else if (errorResponse) {
      errored(errorResponse)
    }

    // GBrain: a statement that streamed rows and then failed (a cancel, a timeout or an error after its first rows) never
    // reached CommandComplete, which is where the row count resets. Left in place, the next statement on this connection
    // stored its rows after that many empty slots: a one-row read came back as [empty, row], so a reader that requires
    // exactly one row refused and `const [row] = rows` read nothing.
    query = results = errorResponse = null
    result = new Result()
    rows = 0
    connectTimer.cancel()
    inflightTimer.cancel()
    ageTimer.cancel()
    silenceTimer.cancel()

    if (initial) {
      noteRoundTrip(performance.now() - startupAt)
      connection.live = true
      onlive(initial)
      if (target_session_attrs) {
        if (!backendParameters.in_hot_standby || !backendParameters.default_transaction_read_only)
          return fetchState()
        else if (tryNext(target_session_attrs, backendParameters))
          return terminate()
      }

      // GBrain (#6930): the array types a pool for this database already fetched are applied without a round trip.
      if (needsTypes && options.array_types && options.array_types.rows) {
        needsTypes = false
        options.array_types.rows.forEach(([oid, typarray]) => addArrayType(oid, typarray))
      }

      if (recovering) {
        const cause = recovering
        recovering = null
        recoveryTold = false
        try {
          options.onrecovered && options.onrecovered({ connection: id, cause })
        } catch (_) {}
      }

      if (needsTypes) {
        initial.reserve && (initial = null)
        return fetchArrayTypes()
      }

      const reserving = initial && initial.reserve
      initial && !reserving && execute(initial)
      options.shared.retries = retries = 0
      initial = null
      if (!reserving && (query || terminated))
        return
    }

    // GBrain: the stock loop skipped a query cancelled while it waited behind another one, so the answer the
    // server still sent for it was read for the next query (the next query resolved with another statement's
    // rows, and the cancelled one never settled). The cancelled query stays current and absorbs its own answer.
    // A server cancel targets the backend, not a statement, so it is only sent when nothing is pipelined behind.
    if (sent.length) {
      query = sent.shift()
      query.active = true
      query.cancelled && (sent.length
        ? query.cancelled.resolve()
        : Connection(options).cancel(query.state, query.cancelled.resolve, query.cancelled.reject))
    }

    flushRetries()

    if (query)
      return armInflight() // Consider opening if able and sent.length < 50

    connection.reserved
      ? !connection.reserved.release && x[5] === 73 // I
        ? ending
          ? terminate()
          : connection.reserved(true)
        : connection.reserved()
      : ending
        ? terminate()
        : onopen(connection)
  }

  function CommandComplete(x) {
    rows = 0

    for (let i = x.length - 1; i > 0; i--) {
      if (x[i] === 32 && x[i + 1] < 58 && result.count === null)
        result.count = +x.toString('utf8', i + 1, x.length - 1)
      if (x[i - 1] >= 65) {
        result.command = x.toString('utf8', 5, i)
        result.state = backend
        break
      }
    }

    final && (final(), final = null)

    if (result.command === 'BEGIN' && max !== 1 && !connection.reserved)
      return errored(Errors.generic('UNSAFE_TRANSACTION', 'Only use sql.begin, sql.reserved or max: 1'))

    if (query.options.simple)
      return BindComplete()

    if (query.cursorFn) {
      result.count && query.cursorFn(result)
      write(Sync)
    }
  }

  function ParseComplete() {
    query.parsing = false
  }

  function BindComplete() {
    !result.statement && (result.statement = query.statement)
    result.columns = query.statement.columns
  }

  function ParameterDescription(x) {
    const length = x.readUInt16BE(5)

    for (let i = 0; i < length; ++i)
      !query.statement.types[i] && (query.statement.types[i] = x.readUInt32BE(7 + i * 4))

    // GBrain (GST-2260): a statement built before this connection's plan generation moved stays out of its new map.
    query.prepare && query.generation === statementGeneration && (statements[query.signature] = query.statement)
    // GBrain: only built-in parameter types are shared; a database's own types may be recreated under a new oid.
    query.typesKey && query.statement.types.every(t => t > 0 && t < 16384)
      && options.shared_types.set(query.typesKey, query.statement.types.slice())
    query.describeFirst && !query.onlyDescribe && (write(prepared(query)), query.describeFirst = false)
    flushRetries()
  }

  function RowDescription(x) {
    if (result.command) {
      results = results || [result]
      results.push(result = new Result())
      result.count = null
      query.statement.columns = null
    }

    const length = x.readUInt16BE(5)
    let index = 7
    let start

    query.statement.columns = Array(length)

    for (let i = 0; i < length; ++i) {
      start = index
      while (x[index++] !== 0);
      const table = x.readUInt32BE(index)
      const number = x.readUInt16BE(index + 4)
      const type = x.readUInt32BE(index + 6)
      query.statement.columns[i] = {
        name: transform.column.from
          ? transform.column.from(x.toString('utf8', start, index - 1))
          : x.toString('utf8', start, index - 1),
        parser: parsers[type],
        table,
        number,
        type
      }
      index += 18
    }

    result.statement = query.statement
    if (query.onlyDescribe)
      return (query.resolve(query.statement), write(Sync))
  }

  async function Authentication(x) {
    const peer = socket
    try {
      const type = x.readUInt32BE(5)
      const handler = type === 0 ? authenticationComplete :
        type === 3 ? AuthenticationCleartextPassword :
        type === 5 ? AuthenticationMD5Password :
        type === 10 ? SASL :
        type === 11 ? SASLContinue :
        type === 12 ? SASLFinal : UnknownAuth
      await handler(x, type, peer)
    } catch (err) {
      if (socket === peer && !peer.destroyed) {
        errored(err)
        peer.destroy()
      }
    }
  }

  function authFailure(code, message) {
    errored(Errors.generic(code, message))
    socket.destroy()
    return false
  }

  function bindingRequired() {
    return authFailure('POSTGRES_CHANNEL_BINDING_REQUIRED', 'Postgres channel_binding=require could not be satisfied: server completed authentication without SCRAM-SHA-256-PLUS.')
  }

  function authenticationComplete() {
    if (channel_binding === 'require' && !(scram && scram.usedPlus && scram.verified))
      return bindingRequired()
    if (scram && !scram.verified)
      return authFailure('SASL_SIGNATURE_MISMATCH', 'The server did not return the correct signature')
    return true
  }

  /* c8 ignore next 5 */
  async function AuthenticationCleartextPassword(x, type, peer) {
    if (channel_binding === 'require')
      return bindingRequired()
    const payload = await Pass()
    if (socket !== peer || peer.destroyed) return
    write(
      b().p().str(payload).z(1).end()
    )
  }

  async function AuthenticationMD5Password(x, type, peer) {
    if (channel_binding === 'require')
      return bindingRequired()
    if (!allow_md5_auth)
      return authFailure('POSTGRES_MD5_AUTH_REFUSED', 'Postgres server requested legacy MD5 password authentication, which is refused by default. Migrate the database role to scram-sha-256, or explicitly opt in with allow_md5_auth=true or GBRAIN_PG_ALLOW_MD5_AUTH=1.')
    const payload = 'md5' + (
      await md5(
        Buffer.concat([
          Buffer.from(await md5((await Pass()) + user)),
          x.subarray(9)
        ])
      )
    )
    if (socket === peer && !peer.destroyed)
      write(b().p().str(payload).z(1).end())
  }

  async function SASL(x, type, peer) {
    const mechanisms = x.toString('utf8', 9).split(b.N).filter(Boolean)
    const offersPlus = mechanisms.includes('SCRAM-SHA-256-PLUS')
    const cbHash = channel_binding !== 'disable' && tlsServerEndPointHash(peer)
    const usedPlus = offersPlus && !!cbHash
    if (!usedPlus && channel_binding === 'require')
      return authFailure('POSTGRES_CHANNEL_BINDING_REQUIRED', 'Postgres channel_binding=require could not negotiate SCRAM-SHA-256-PLUS.')
    if (!usedPlus && !mechanisms.includes('SCRAM-SHA-256'))
      return authFailure('SASL_MECHANISM_UNSUPPORTED', 'Server did not offer SCRAM-SHA-256 or SCRAM-SHA-256-PLUS')
    const gs2 = usedPlus ? 'p=tls-server-end-point,,' : !offersPlus && cbHash ? 'y,,' : 'n,,'
    const cbindInput = (usedPlus ? Buffer.concat([Buffer.from(gs2), cbHash]) : Buffer.from(gs2)).toString('base64')
    const nonce = (await crypto.randomBytes(18)).toString('base64')
    if (socket !== peer || peer.destroyed) return
    const clientFirstBare = 'n=*,r=' + nonce
    scram = { nonce, clientFirstBare, gs2, cbindInput, usedPlus, continued: false, serverSignature: null, verified: false }
    const first = gs2 + clientFirstBare
    write(b().p().str((usedPlus ? 'SCRAM-SHA-256-PLUS' : 'SCRAM-SHA-256') + b.N).i32(Buffer.byteLength(first)).str(first).end())
  }

  async function SASLContinue(x, type, peer) {
    const state = scram
    const serverFirst = x.toString('utf8', 9)
    const res = Object.create(null)
    for (const attr of serverFirst.split(',')) {
      if (!/^[a-zA-Z]=/.test(attr) || attr[0] in res || attr[0] === 'm')
        return authFailure('SASL_INVALID_MESSAGE', 'Invalid SCRAM server-first attributes')
      res[attr[0]] = attr.slice(2)
    }
    const iterations = Number(res.i)
    if (!state || state.continued || !res.r || !res.r.startsWith(state.nonce) || res.r.length === state.nonce.length
      || !res.s || !/^[1-9][0-9]*$/.test(res.i) || !Number.isSafeInteger(iterations) || iterations > 1000000)
      return authFailure('SASL_INVALID_MESSAGE', 'Invalid SCRAM server nonce, salt, or iteration count')
    state.continued = true
    const password = await Pass()
    const salt = Buffer.from(res.s, 'base64')
    const saltedPassword = typeof crypto.pbkdf2 === 'function'
      ? await new Promise((resolve, reject) => crypto.pbkdf2(password, salt, iterations, 32, 'sha256', (err, key) => err ? reject(err) : resolve(key)))
      : await crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256')
    const clientKey = await hmac(saltedPassword, 'Client Key')
    const finalWithoutProof = 'c=' + state.cbindInput + ',r=' + res.r
    const auth = state.clientFirstBare + ',' + serverFirst + ',' + finalWithoutProof
    state.serverSignature = (await hmac(await hmac(saltedPassword, 'Server Key'), auth)).toString('base64')
    const payload = finalWithoutProof + ',p=' + xor(
      clientKey, Buffer.from(await hmac(await sha256(clientKey), auth))
    ).toString('base64')
    if (socket === peer && !peer.destroyed && scram === state)
      write(b().p().str(payload).end())
  }

  function SASLFinal(x) {
    const verifier = x.toString('utf8', 9).split(b.N, 1)[0].split(',')[0]
    if (!scram || !scram.serverSignature || !verifier.startsWith('v=') || !equalSignature(verifier.slice(2), scram.serverSignature))
      return authFailure('SASL_SIGNATURE_MISMATCH', 'The server did not return the correct signature')
    scram.verified = true
  }

  function Pass() {
    return Promise.resolve(typeof options.pass === 'function'
      ? options.pass()
      : options.pass
    )
  }

  function NoData() {
    result.statement = query.statement
    result.statement.columns = []
    if (query.onlyDescribe)
      return (query.resolve(query.statement), write(Sync))
  }

  function BackendKeyData(x) {
    backend.pid = x.readUInt32BE(5)
    backend.secret = x.readUInt32BE(9)
  }

  async function fetchArrayTypes() {
    needsTypes = false
    let types
    try {
      types = await new Query([`
        select b.oid, b.typarray
        from pg_catalog.pg_type a
        left join pg_catalog.pg_type b on b.oid = a.typelem
        where a.typcategory = 'A'
        group by b.oid, b.typarray
        order by b.oid
      `], [], execute)
    } catch (error) {
      // GBrain (#6355): the fetch failed or its connection closed; errored() has already told the caller's query, and
      // connected() re-arms the fetch for the next connection. Nothing awaits this promise, so it must not reject.
      return
    }
    types.forEach(({ oid, typarray }) => addArrayType(oid, typarray))
    options.array_types && (options.array_types.rows = types.map(({ oid, typarray }) => [oid, typarray]))
  }

  function addArrayType(oid, typarray) {
    if (!!options.parsers[typarray] && !!options.serializers[typarray]) return
    const parser = options.parsers[oid]
    options.shared.typeArrayMap[oid] = typarray
    options.parsers[typarray] = (xs) => arrayParser(xs, parser, typarray)
    options.parsers[typarray].array = true
    options.serializers[typarray] = (xs) => arraySerializer(xs, options.serializers[oid], options, typarray)
  }

  function tryNext(x, xs) {
    return (
      (x === 'read-write' && xs.default_transaction_read_only === 'on') ||
      (x === 'read-only' && xs.default_transaction_read_only === 'off') ||
      (x === 'primary' && xs.in_hot_standby === 'on') ||
      (x === 'standby' && xs.in_hot_standby === 'off') ||
      (x === 'prefer-standby' && xs.in_hot_standby === 'off' && options.host[retries])
    )
  }

  function fetchState() {
    const query = new Query([`
      show transaction_read_only;
      select pg_catalog.pg_is_in_recovery()
    `], [], execute, null, { simple: true })
    query.resolve = ([[a], [b]]) => {
      backendParameters.default_transaction_read_only = a.transaction_read_only
      backendParameters.in_hot_standby = b.pg_is_in_recovery ? 'on' : 'off'
    }
    query.execute()
  }

  function ErrorResponse(x) {
    if (query) {
      (query.cursorFn || query.describeFirst) && write(Sync)
      errorResponse = Errors.postgres(parseError(x))
    } else {
      errored(Errors.postgres(parseError(x)))
    }
  }

  function retry(q, error) {
    delete statements[q.signature]
    q.retried = error
    deferredRetries.push(q)
    flushRetries()
  }

  // GBrain: a describe-first or cursor query writes its next messages only when the server answers its first
  // ones. A retry written in that gap lands between them on the wire, and every later response is then read
  // for the wrong query (rows built with another statement's columns). Retries wait for that query.
  function flushRetries() {
    while (deferredRetries.length && !(lastWritten && (lastWritten.describeFirst || lastWritten.cursorFn)))
      execute(deferredRetries.shift())
  }

  function NotificationResponse(x) {
    if (!onnotify)
      return

    let index = 9
    while (x[index++] !== 0);
    onnotify(
      x.toString('utf8', 9, index - 1),
      x.toString('utf8', index, x.length - 1)
    )
  }

  async function PortalSuspended() {
    try {
      const x = await Promise.resolve(query.cursorFn(result))
      rows = 0
      x === CLOSE
        ? write(Close(query.portal))
        : (result = new Result(), write(Execute('', query.cursorRows)))
    } catch (err) {
      write(Sync)
      query.reject(err)
    }
  }

  function CloseComplete() {
    result.count && query.cursorFn(result)
    query.resolve(result)
  }

  function CopyInResponse() {
    stream = new Stream.Writable({
      autoDestroy: true,
      write(chunk, encoding, callback) {
        socket.write(b().d().raw(chunk).end(), callback)
      },
      destroy(error, callback) {
        callback(error)
        socket.write(b().f().str(error + b.N).end())
        stream = null
      },
      final(callback) {
        socket.write(b().c().end())
        final = callback
        stream = null
      }
    })
    query.resolve(stream)
  }

  function CopyOutResponse() {
    stream = new Stream.Readable({
      read() { socket.resume() }
    })
    query.resolve(stream)
  }

  /* c8 ignore next 3 */
  function CopyBothResponse() {
    stream = new Stream.Duplex({
      autoDestroy: true,
      read() { socket.resume() },
      /* c8 ignore next 11 */
      write(chunk, encoding, callback) {
        socket.write(b().d().raw(chunk).end(), callback)
      },
      destroy(error, callback) {
        callback(error)
        socket.write(b().f().str(error + b.N).end())
        stream = null
      },
      final(callback) {
        socket.write(b().c().end())
        final = callback
      }
    })
    query.resolve(stream)
  }

  function CopyData(x) {
    stream && (stream.push(x.subarray(5)) || socket.pause())
  }

  function CopyDone() {
    stream && stream.push(null)
    stream = null
  }

  function NoticeResponse(x) {
    onnotice
      ? onnotice(parseError(x))
      : console.log(parseError(x)) // eslint-disable-line

  }

  /* c8 ignore next 3 */
  function EmptyQueryResponse() {
    /* noop */
  }

  /* c8 ignore next 3 */
  function FunctionCallResponse() {
    errored(Errors.notSupported('FunctionCallResponse'))
  }

  /* c8 ignore next 3 */
  function NegotiateProtocolVersion() {
    errored(Errors.notSupported('NegotiateProtocolVersion'))
  }

  /* c8 ignore next 3 */
  function UnknownMessage(x) {
    console.error('Postgres.js : Unknown Message:', x[0]) // eslint-disable-line
  }

  /* c8 ignore next 3 */
  function UnknownAuth(x, type) {
    console.error('Postgres.js : Unknown Auth:', type) // eslint-disable-line
  }

  /* Messages */
  function Bind(parameters, types, statement = '', portal = '') {
    let prev
      , type

    b().B().str(portal + b.N).str(statement + b.N).i16(0).i16(parameters.length)

    parameters.forEach((x, i) => {
      if (x === null)
        return b.i32(0xFFFFFFFF)

      type = types[i]
      parameters[i] = x = type in options.serializers
        ? options.serializers[type](x)
        : '' + x

      prev = b.i
      b.inc(4).str(x).i32(b.i - prev - 4, prev)
    })

    b.i16(0)

    return b.end()
  }

  function Parse(str, parameters, types, name = '') {
    b().P().str(name + b.N).str(str + b.N).i16(parameters.length)
    parameters.forEach((x, i) => b.i32(types[i] || 0))
    return b.end()
  }

  function Describe(x, name = '') {
    return b().D().str(x).str(name + b.N).end()
  }

  function Execute(portal = '', rows = 0) {
    return Buffer.concat([
      b().E().str(portal + b.N).i32(rows).end(),
      Flush
    ])
  }

  function Close(portal = '') {
    return Buffer.concat([
      b().C().str('P').str(portal + b.N).end(),
      b().S().end()
    ])
  }

  function StartupMessage() {
    return cancelMessage || b().inc(4).i16(3).z(2).str(
      Object.entries(Object.assign({
        user,
        database,
        client_encoding: 'UTF8'
      },
        options.connection
      )).filter(([, v]) => v).map(([k, v]) => k + b.N + v).join(b.N)
    ).z(2).end(0)
  }

}

function parseError(x) {
  const error = {}
  let start = 5
  for (let i = 5; i < x.length - 1; i++) {
    if (x[i] === 0) {
      error[errorFields[x[start]]] = x.toString('utf8', start + 1, i)
      start = i + 1
    }
  }
  return error
}

function equalSignature(actual, expected) {
  const a = Buffer.from(actual), b = Buffer.from(expected)
  if (a.length !== b.length) return false
  if (typeof crypto.timingSafeEqual === 'function') return crypto.timingSafeEqual(a, b)
  let different = 0
  for (let i = 0; i < a.length; i++) different |= a[i] ^ b[i]
  return different === 0
}

function tlsServerEndPointHash(sock) {
  if (!sock || !sock.encrypted || typeof sock.getPeerCertificate !== 'function') return null
  try {
    const peer = sock.getPeerCertificate(true)
    if (!peer || !Buffer.isBuffer(peer.raw) || !peer.raw.length) return null
    const raw = peer.raw
    function tlv(offset, limit, tag) {
      if (offset + 2 > limit || raw[offset++] !== tag) throw Error('Invalid DER tag')
      let length = raw[offset++]
      if (length >= 128) {
        const n = length - 128
        if (!n || n > 4 || offset + n > limit) throw Error('Invalid DER length')
        length = raw.readUIntBE(offset, n)
        offset += n
      }
      if (offset + length > limit) throw Error('Truncated DER')
      return { start: offset, end: offset + length }
    }
    function oid(seq) {
      const id = tlv(seq.start, seq.end, 6)
      const arcs = []
      let arc = 0
      for (let i = id.start; i < id.end; i++) {
        arc = arc * 128 + (raw[i] & 127)
        if (!Number.isSafeInteger(arc)) throw Error('Invalid DER OID')
        if (raw[i] < 128) {
          if (!arcs.length) {
            const first = Math.min(2, Math.floor(arc / 40))
            arcs.push(first)
            arc -= first * 40
          }
          arcs.push(arc)
          arc = 0
        }
      }
      if (!arcs.length || raw[id.end - 1] >= 128) throw Error('Incomplete DER OID')
      return { value: arcs.join('.'), end: id.end }
    }
    const cert = tlv(0, raw.length, 48)
    const tbs = tlv(cert.start, cert.end, 48)
    const algorithm = tlv(tbs.end, cert.end, 48)
    const signature = oid(algorithm)
    let hash = {
      '1.2.840.113549.1.1.4': 'sha256', '1.2.840.113549.1.1.5': 'sha256', '1.2.840.113549.1.1.11': 'sha256',
      '1.2.840.10045.4.1': 'sha256', '1.2.840.10045.4.3.2': 'sha256', '1.2.840.10040.4.3': 'sha256', '2.16.840.1.101.3.4.3.2': 'sha256',
      '1.2.840.113549.1.1.12': 'sha384', '1.2.840.10045.4.3.3': 'sha384',
      '1.2.840.113549.1.1.13': 'sha512', '1.2.840.10045.4.3.4': 'sha512'
    }[signature.value]
    if (signature.value === '1.2.840.113549.1.1.10') {
      hash = 'sha256'
      if (signature.end < algorithm.end) {
        const params = tlv(signature.end, algorithm.end, 48)
        if (params.start < params.end && raw[params.start] === 160) {
          const explicit = tlv(params.start, params.end, 160)
          const hashId = oid(tlv(explicit.start, explicit.end, 48))
          hash = {
            '1.3.14.3.2.26': 'sha256', '2.16.840.1.101.3.4.2.1': 'sha256',
            '2.16.840.1.101.3.4.2.2': 'sha384', '2.16.840.1.101.3.4.2.3': 'sha512'
          }[hashId.value]
        }
      }
    }
    return hash ? crypto.createHash(hash).update(raw).digest() : null
  } catch (_) {
    return null
  }
}

function md5(x) {
  return crypto.createHash('md5').update(x).digest('hex')
}

function hmac(key, x) {
  return crypto.createHmac('sha256', key).update(x).digest()
}

function sha256(x) {
  return crypto.createHash('sha256').update(x).digest()
}

function xor(a, b) {
  const length = Math.max(a.length, b.length)
  const buffer = Buffer.allocUnsafe(length)
  for (let i = 0; i < length; i++)
    buffer[i] = a[i] ^ b[i]
  return buffer
}

// GBrain (#6543 A4): what one statement does to the connection's statement_timeout, in order: `set` (`local`, `ms`;
// 0 disables it, undefined is DEFAULT), `reset` (RESET statement_timeout / RESET ALL / DISCARD ALL), `end` (a
// transaction began or ended, which drops a SET LOCAL), and `unknown` for a change whose value cannot be read here.
// Dollar-quoted bodies are skipped, so a function body's BEGIN/END is not a transaction boundary.
const budgetSyntax = /(?:^|;)\s*(begin|start\s+transaction|commit|end|abort|rollback(?!\s+(?:to|prepared)\b))\b|\bset\s+(local\s+|session\s+)?statement_timeout\s*(?:=|\bto\b)\s*('(?:[^']|'')*'|[^\s;)]+)|\breset\s+(?:statement_timeout|all)\b|\bdiscard\s+all\b|\bset_config\s*\(\s*'statement_timeout'\s*,\s*('(?:[^']|'')*'|\$\d+)\s*,\s*([^)\s]+)\s*\)/gi

function statementTimeoutChanges(text, parameters) {
  const changes = []
  const plain = String(text || '').replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$/g, ' ')
  budgetSyntax.lastIndex = 0
  let m
  while ((m = budgetSyntax.exec(plain))) {
    if (m[1]) {
      changes.push({ kind: 'end' })
    } else if (m[3] !== undefined) {
      const ms = timeoutMs(m[3], parameters)
      changes.push(Number.isNaN(ms) ? { kind: 'unknown' } : { kind: 'set', local: /^local/i.test(m[2] || ''), ms })
    } else if (m[4] !== undefined) {
      const ms = timeoutMs(m[4], parameters)
      const local = parameterValue(m[5], parameters)
      changes.push(Number.isNaN(ms) || local === undefined ? { kind: 'unknown' } : { kind: 'set', local: /^(t|true|on|1)$/i.test(local), ms })
    } else {
      changes.push({ kind: 'reset' })
    }
  }
  return changes
}

function parameterValue(raw, parameters) {
  const p = /^\$(\d+)$/.exec(raw.trim())
  if (p) {
    const v = parameters && parameters[p[1] - 1]
    return v === null || v === undefined ? undefined : String(v)
  }
  const v = raw.trim()
  return /^'.*'$/s.test(v) ? v.slice(1, -1).replace(/''/g, "'") : v
}

function timeoutMs(raw, parameters) {
  const v = parameterValue(raw, parameters)
  if (v === undefined)
    return NaN
  if (/^default$/i.test(v.trim()))
    return undefined
  const m = /^\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*$/i.exec(v)
  if (!m)
    return NaN
  const unit = (m[2] || 'ms').toLowerCase()
  return Math.round(+m[1] * { us: 0.001, ms: 1, s: 1000, min: 60000, h: 3600000, d: 86400000 }[unit])
}

Connection.statementTimeoutChanges = statementTimeoutChanges

// GBrain (#13838): whether a server at this address answers a new connection: any byte to an SSLRequest, a close or a
// reset. Two tries in a row have to fail, and one during which this process itself was held up doesn't count. Connections
// that ask at the same time share the answer.
const asking = new Map()
const ANSWER_TIMEOUT = 4000

function answering(host, port) {
  const key = host + ':' + port
  asking.has(key) || asking.set(key, ask().finally(() => asking.delete(key)))
  return asking.get(key)

  async function ask() {
    for (let failed = 0; failed < 2;) {
      const start = performance.now()
      if (await once())
        return true
      performance.now() - start < ANSWER_TIMEOUT + 1000 && failed++
    }
    return false
  }

  function once() {
    return new Promise(resolve => {
      const s = new net.Socket()
          , done = x => (clearTimeout(t), s.destroy(), resolve(x))
          , t = setTimeout(done, ANSWER_TIMEOUT, false)
      let reached = false
      s.on('connect', () => (reached = true, s.write(SSLRequest)))
      s.on('data', () => done(true))
      s.on('error', () => done(reached))
      s.on('close', () => done(reached))
      s.connect(port, host)
    })
  }
}

function timer(fn, seconds) {
  seconds = typeof seconds === 'function' ? seconds() : seconds
  if (!seconds)
    return { cancel: noop, start: noop }

  let timer
  return {
    cancel() {
      timer && (clearTimeout(timer), timer = null)
    },
    start() {
      timer && clearTimeout(timer)
      timer = setTimeout(done, seconds * 1000, arguments)
    }
  }

  function done(args) {
    fn.apply(null, args)
    timer = null
  }
}
