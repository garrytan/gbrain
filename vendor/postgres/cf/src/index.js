import { process } from '../polyfills.js'
import { os } from '../polyfills.js'
import { fs } from '../polyfills.js'

import {
  mergeUserTypes,
  inferType,
  Parameter,
  Identifier,
  Builder,
  toPascal,
  pascal,
  toCamel,
  camel,
  toKebab,
  kebab,
  fromPascal,
  fromCamel,
  fromKebab
} from './types.js'

import Connection from './connection.js'
import { Query, CLOSE } from './query.js'
import Queue from './queue.js'
import { Errors, PostgresError, markOfDatabase } from './errors.js'
import Subscribe from './subscribe.js'
import largeObject from './large.js'

Object.assign(Postgres, {
  PostgresError,
  parseSecurityOptions,
  toPascal,
  pascal,
  toCamel,
  camel,
  toKebab,
  kebab,
  fromPascal,
  fromCamel,
  fromKebab,
  BigInt: {
    to: 20,
    from: [20],
    parse: x => BigInt(x), // eslint-disable-line
    serialize: x => x.toString()
  }
})

// GBrain (#13838): called as a statement is issued, in its caller's own async context; what it returns is called once the
// statement goes out to the server. So a caller can tell whether anything it asked for was ever sent.
Postgres.onquery = null

export default Postgres

function Postgres(a, b) {
  const options = parseOptions(a, b)
      , subscribe = options.no_subscribe || Subscribe(Postgres, { ...options })

  let ending = false

  const queries = WaitQueue()
      , connecting = Queue()
      , reserved = Queue()
      , closed = Queue()
      , ended = Queue()
      , open = Queue()
      , busy = Queue()
      , full = Queue()
      , draining = Queue()
      , queues = { connecting, reserved, closed, ended, open, busy, full }
      , outage = outageAt(options)

  let reached = false
    , tried = false
    , outwaited = false
    , waitTimer = null
    , redial = null

  const connections = [...Array(options.max)].map(() => Connection(options, queues, { onopen, onend, onclose, onstuck, ondesync, onunreachable, onunsent, onlive, onanswered }))

  const sql = Sql(handler)

  // GBrain: the pool's own queue lengths, read-only, for the consumer's pool diagnostics (#6317). A property
  // getter, not an Object.assign member: Object.assign reads a getter once and copies its value, which froze
  // these numbers at construction (#6383). `inflight_oldest_ms` is the age of the oldest head statement across
  // the pool's connections and `completed` counts every ReadyForQuery that settled a statement.
  Object.defineProperty(sql, 'pool', {
    enumerable: false,
    get() {
      const now = performance.now()
      return {
        max: options.max,
        open: open.length,
        busy: busy.length,
        full: full.length + draining.length,
        reserved: reserved.length,
        connecting: connecting.length,
        closed: closed.length,
        ended: ended.length,
        queued: queries.length,
        inflight_oldest_ms: connections.reduce((age, c) => c.inflightSince ? Math.max(age, Math.round(now - c.inflightSince)) : age, 0),
        // GBrain (#6543 A4): the oldest head statement past its own budget (the cap the driver retires it at), 0 when none is.
        inflight_over_budget_ms: connections.reduce((age, c) => c.inflightSince && c.inflightCap && now - c.inflightSince > c.inflightCap ? Math.max(age, Math.round(now - c.inflightSince)) : age, 0),
        completed: options.shared.completed
      }
    }
  })

  // GBrain: the server backend pids of this pool's connections that have a live session (any queue but `closed`, and not
  // while `connecting`, when the pid may still be the previous session's). Each is the pid the server sent over this
  // connection's own socket, so a caller can tell its own backends in pg_stat_activity from another client's that copies
  // its application_name. Read-only; a getter, so every read is current.
  Object.defineProperty(sql, 'backend_pids', {
    enumerable: false,
    get() {
      return connections.filter(c => c.queue !== closed && c.queue !== connecting && Number.isInteger(c.backend_pid)).map(c => c.backend_pid)
    }
  })

  Object.assign(sql, {
    get parameters() { return options.parameters },
    largeObject: largeObject.bind(null, sql),
    subscribe,
    CLOSE,
    END: CLOSE,
    PostgresError,
    options,
    reserve,
    listen,
    begin,
    close,
    end
  })

  return sql

  function Sql(handler) {
    handler.debug = options.debug

    Object.entries(options.types).reduce((acc, [name, type]) => {
      acc[name] = (x) => new Parameter(x, type.to)
      return acc
    }, typed)

    Object.assign(sql, {
      types: typed,
      typed,
      unsafe,
      notify,
      array,
      json,
      file
    })

    return sql

    function typed(value, type) {
      return new Parameter(value, type)
    }

    function sql(strings, ...args) {
      const query = strings && Array.isArray(strings.raw)
        ? new Query(strings, args, handler, cancel)
        : typeof strings === 'string' && !args.length
          ? new Identifier(options.transform.column.to ? options.transform.column.to(strings) : strings)
          : new Builder(strings, args)
      return query
    }

    function unsafe(string, args = [], options = {}) {
      arguments.length === 2 && !Array.isArray(args) && (options = args, args = [])
      const query = new Query([string], args, handler, cancel, {
        prepare: false,
        ...options,
        simple: 'simple' in options ? options.simple : args.length === 0
      })
      return query
    }

    function file(path, args = [], options = {}) {
      arguments.length === 2 && !Array.isArray(args) && (options = args, args = [])
      const query = new Query([], args, (query) => {
        fs.readFile(path, 'utf8', (err, string) => {
          if (err)
            return query.reject(err)

          query.strings = [string]
          handler(query)
        })
      }, cancel, {
        ...options,
        simple: 'simple' in options ? options.simple : args.length === 0
      })
      return query
    }
  }

  async function listen(name, fn, onlisten) {
    const listener = { fn, onlisten }

    const sql = listen.sql || (listen.sql = Postgres({
      ...options,
      max: 1,
      idle_timeout: null,
      max_lifetime: null,
      fetch_types: false,
      onclose() {
        Object.entries(listen.channels).forEach(([name, { listeners }]) => {
          delete listen.channels[name]
          Promise.all(listeners.map(l => listen(name, l.fn, l.onlisten).catch(() => { /* noop */ })))
        })
      },
      onnotify(c, x) {
        c in listen.channels && listen.channels[c].listeners.forEach(l => l.fn(x))
      }
    }))

    const channels = listen.channels || (listen.channels = {})
        , exists = name in channels

    if (exists) {
      channels[name].listeners.push(listener)
      const result = await channels[name].result
      listener.onlisten && listener.onlisten()
      return { state: result.state, unlisten }
    }

    channels[name] = { result: sql`listen ${
      sql.unsafe('"' + name.replace(/"/g, '""') + '"')
    }`, listeners: [listener] }
    const result = await channels[name].result
    listener.onlisten && listener.onlisten()
    return { state: result.state, unlisten }

    async function unlisten() {
      if (name in channels === false)
        return

      channels[name].listeners = channels[name].listeners.filter(x => x !== listener)
      if (channels[name].listeners.length)
        return

      delete channels[name]
      return sql`unlisten ${
        sql.unsafe('"' + name.replace(/"/g, '""') + '"')
      }`
    }
  }

  async function notify(channel, payload) {
    return await sql`select pg_notify(${ channel }, ${ '' + payload })`
  }

  function own(c) {
    const queue = Queue()
    let busy = false, fence = null, holding = null, releasing = false, discarding = false, discardPromise = null
    const reservation = c.reserved = (ended = false) => {
      if (c.reserved !== reservation)
        return
      busy = false
      if (ended) {
        releasing = true
        reservation.reject(Errors.generic('CONNECTION_CLOSED', 'Transaction has ended'))
      }
      const completed = fence
      fence = null
      if (completed && completed.cancelPromise) {
        holding = completed
        completed.cancelPromise.then(() => {
          if (c.reserved !== reservation || holding !== completed)
            return
          holding = null
          pump()
        }, reservation.discard)
      } else {
        pump()
      }
    }
    reservation.enqueue = q => {
      if (c.reserved !== reservation || releasing || discarding)
        return q.reject(Errors.generic('CONNECTION_CLOSED', 'Connection is no longer owned'))
      queue.push(q)
      pump()
    }
    reservation.reject = error => {
      while (queue.length)
        queue.shift().reject(error)
    }
    reservation.discard = () => {
      if (c.reserved !== reservation)
        return
      c.reserved = null
      c.queue !== ended && move(c, ended)
      reservation.reject(Errors.generic('CONNECTION_CLOSED', 'Connection was discarded'))
      c.terminate()
    }
    // A Terminate message on the busy socket cannot interrupt its current
    // statement. Preserve the fenced Query/canceller until CancelRequest and
    // the query's backend response settle; never let a later query use it.
    // The bounded fallback still discards, but rejects as unconfirmed.
    reservation.cancelAndDiscard = ({ timeout = 2000 } = {}) => {
      if (discardPromise)
        return discardPromise
      if (c.reserved !== reservation)
        return Promise.resolve()
      discarding = true
      reservation.reject(Errors.generic('CONNECTION_CLOSED', 'Connection is being discarded'))
      const q = fence || holding
      if (!q) {
        // A busy, unfenced query has no retained canceller/settlement proof.
        // Retire the socket but never report that as confirmed server stop.
        const unconfirmed = busy
        reservation.discard()
        return discardPromise = unconfirmed
          ? Promise.reject(Errors.generic('CANCEL_UNCONFIRMED', 'Busy unfenced query cancellation cannot be confirmed'))
          : Promise.resolve()
      }
      let timer
      let cancelling
      try {
        cancelling = q.cancel()
      } catch (error) {
        reservation.discard()
        return discardPromise = Promise.reject(error)
      }
      discardPromise = Promise.race([
        Promise.all([
          cancelling,
          Promise.prototype.then.call(q, () => {}, error => {
            if (!error || error.code !== '57014')
              throw error
          })
        ]),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Errors.generic('CANCEL_UNCONFIRMED', 'Query cancellation did not settle before discard')), timeout)
        })
      ]).then(() => {}).finally(() => {
        clearTimeout(timer)
        reservation.discard()
      })
      return discardPromise
    }
    reservation.releaseConnection = () => {
      if (c.reserved !== reservation)
        return
      releasing = true
      pump()
    }
    return reservation

    function pump() {
      if (c.reserved !== reservation || discarding || holding || fence)
        return
      while (queue.length) {
        const q = queue.peek()
        if (q.cancelled) {
          queue.shift()
          continue
        }
        if (busy && (q.options.cancelFence || c.queue === full))
          return
        queue.shift()
        busy = true
        if (q.options.cancelFence)
          fence = q
        const ready = c.execute(q)
        move(c, ready ? reserved : full)
        if (fence || !ready)
          return
      }
      if (!busy) {
        if (releasing) {
          c.reserved = null
          onopen(c, true)
        } else {
          move(c, reserved)
        }
      }
    }
  }

  async function reserve({ signal } = {}) {
    signal && signal.throwIfAborted()
    if (ending)
      throw Errors.connection('CONNECTION_ENDED', options, options)
    const onsent = Postgres.onquery && Postgres.onquery()
    const sql = open.length
      ? claim(open.pop())
      : await new Promise((resolve, reject) => {
        let settled = false
        const query = {
          reserve: c => { if (settle()) resolve(claim(c)) },
          reject: error => { if (settle()) reject(error) }
        }
        const abort = () => query.reject(signal.reason)
        function settle() {
          if (settled)
            return false
          settled = true
          queries.remove(query)
          signal && signal.removeEventListener('abort', abort)
          return true
        }
        if (signal)
          signal.addEventListener('abort', abort, { once: true })
        if (outOfReach())
          return awaitServer(query)
        queries.push(query)
        closed.length && connect(closed.shift(), query)
      })
    onsent && onsent()

    if (signal && signal.aborted) {
      sql.release()
      signal.throwIfAborted()
    }

    return sql

    function claim(c) {
      move(c, reserved)
      const reservation = own(c)
      reservation.release = true
      const sql = Sql(q => reservation.enqueue(issued(q)))
      sql.release = reservation.releaseConnection
      sql.discard = reservation.discard
      sql.cancelAndDiscard = reservation.cancelAndDiscard
      return sql
    }
  }

  async function begin(options, fn) {
    !fn && (fn = options, options = '')
    // GBrain (#6930): `{ first }` opts one transaction in to sending its first statement right behind BEGIN, before
    // BEGIN's answer, on a pool that pipelines inside transactions (transaction_pipeline). Only that one statement, and
    // only when `first(text)` accepts its text: if BEGIN fails it runs in autocommit, so the caller's test must accept
    // nothing but a read or a transaction-local set_config (a no-op outside a transaction), never a write. Every
    // other statement, the first one too when the test refuses it, waits for BEGIN's answer as before, and a failed
    // BEGIN rejects them unsent. The transaction still settles only after `fn` does.
    const first = typeof options === 'object' && options.first && sql.options.transaction_pipeline > sql.options.max_pipeline
      ? options.first
      : null
    // GBrain (GBRA-156): `{ early }` sends every statement it accepts, in order, behind BEGIN before BEGIN's answer,
    // on any pool that pipelines inside a transaction (a pipelining pool, or transaction_pipeline behind a pooler that
    // does not). The first statement it refuses, and every later one, waits for the answer. If BEGIN fails the accepted
    // statements run in autocommit, so `early` must accept only reads and transaction-local set_config, never a write.
    const early = typeof options === 'object' && options.early
      && (sql.options.transaction_pipeline > sql.options.max_pipeline || sql.options.max_pipeline > 0)
      ? options.early
      : null
    const signal = typeof options === 'object' && options ? options.signal : null
    if (signal && signal.aborted)
      throw Errors.generic('57014', 'canceling statement due to user request')
    typeof options === 'object' && (options = options.mode || '')
    let savepoints = 0
      , connection
      , prepare = null
      , opening = null
      , firstSeen = false
      , held = false
      , written
      , entered = false
      , onAbort

    const begun = sql.unsafe('begin ' + options.replace(/[^a-z ]/ig, ''), [], { onexecute }).execute()
    if (signal) {
      onAbort = () => {
        if (!connection) {
          begun.cancel().catch(() => {})
        } else if (!entered && connection.reserved) {
          connection.reserved.discard()
        }
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      if (!first && !early) {
        await begun
        entered = true
        return await raceClose(scope(connection, fn))
      }
      await Promise.race([new Promise(resolve => written = resolve), begun])
      opening = begun.then(() => { opening = null })
      opening.catch(() => { /* each held statement rejects with BEGIN's error */ })
      entered = true
      const ran = raceClose(scope(connection, fn))
      const [opened, result] = await Promise.allSettled([begun, ran])
      if (opened.status === 'rejected')
        throw opened.reason
      if (result.status === 'rejected')
        throw result.reason
      return result.value
    } catch (error) {
      throw error
    } finally {
      signal && onAbort && signal.removeEventListener('abort', onAbort)
    }

    // GBrain (#7358): the close handler leaves the connection when the transaction settles; left in place, it kept the
    // transaction's result reachable from the pooled connection until its next transaction.
    async function raceClose(ran) {
      const c = connection
      let onclose
      try {
        return await Promise.race([ran, new Promise((_, reject) => c.onclose = onclose = reject)])
      } finally {
        c.onclose === onclose && (c.onclose = null)
      }
    }

    async function scope(c, fn, name) {
      const reservation = c.reserved
      if (!reservation)
        throw Errors.generic('CONNECTION_CLOSED', 'Transaction connection is no longer owned')
      const sql = Sql(handler)
      sql.savepoint = savepoint
      sql.prepare = x => prepare = x.replace(/[^a-z0-9$-_. ]/gi)
      sql.discard = reservation.discard
      sql.cancelAndDiscard = reservation.cancelAndDiscard
      let uncaughtError
        , result

      name && await sql`savepoint ${ sql(name) }`
      try {
        result = await new Promise((resolve, reject) => {
          const x = fn(sql)
          Promise.resolve(Array.isArray(x) ? Promise.all(x) : x).then(resolve, reject)
        })

        if (uncaughtError)
          throw uncaughtError
      } catch (e) {
        await (name
          ? sql`rollback to ${ sql(name) }`
          : sql`rollback`
        )
        throw e instanceof PostgresError && e.code === '25P02' && uncaughtError || e
      }

      if (!name) {
        prepare
          ? await sql`prepare transaction '${ sql.unsafe(prepare) }'`
          : await sql`commit`
      }

      return result

      function savepoint(name, fn) {
        if (c.reserved !== reservation)
          return Promise.reject(Errors.generic('CONNECTION_CLOSED', 'Transaction connection is no longer owned'))
        if (name && Array.isArray(name.raw))
          return savepoint(sql => sql.apply(sql, arguments))

        arguments.length === 1 && (fn = name, name = null)
        return scope(c, fn, 's' + savepoints++ + (name ? '_' + name : ''))
      }

      function handler(q) {
        q.catch(e => uncaughtError || (uncaughtError = e))
        if (!reservation || c.reserved !== reservation)
          return q.reject(Errors.generic('CONNECTION_CLOSED', 'Transaction connection is no longer owned'))
        // GBrain (#6930, GBRA-156): while BEGIN is unanswered only accepted statements are sent (the first one for
        // `first`; each one until one is refused for `early`); the rest wait, in order. A statement is accepted on its
        // text (`$n` for each argument, as statementText builds it) only when every argument is a parameter value: a
        // fragment (a query, a helper, an identifier) would carry SQL the test never saw.
        if (opening) {
          const strings = Array.isArray(q.strings) ? q.strings : [String(q.strings)]
          const test = early || !firstSeen && first
          const sent = !held && test
            && q.args.every(x => !(x instanceof Query || x instanceof Builder || x instanceof Identifier || Array.isArray(x) && x.some(y => y instanceof Query)))
            && test(strings.reduce((a, s, i) => a + '$' + i + s))
          firstSeen = true
          if (!sent) {
            held = true
            return opening.then(() => handler(q), q.reject)
          }
        }
        reservation.enqueue(issued(q))
      }
    }

    function onexecute(c) {
      connection = c
      move(c, reserved)
      own(c)
      written && written()
    }
  }

  function move(c, queue) {
    c.queue.remove(c)
    queue.push(c)
    c.queue = queue
    queue === open
      ? c.idleTimer.start()
      : c.idleTimer.cancel()
    return c
  }

  function json(x) {
    return new Parameter(x, 3802)
  }

  function array(x, type) {
    if (!Array.isArray(x))
      return array(Array.from(arguments))

    return new Parameter(x, type || (x.length ? inferType(x) || 25 : 0), options.shared.typeArrayMap)
  }

  function issued(query) {
    query.onsent = Postgres.onquery && Postgres.onquery()
    return query
  }

  function handler(query) {
    if (ending)
      return query.reject(Errors.connection('CONNECTION_ENDED', options, options))

    if (query.cancelled)
      return

    issued(query)

    if (outOfReach())
      return awaitServer(query)

    // GBrain: the most recently idle connection takes the next statement, so a lightly used pool keeps one warm
    // connection and the rest close through idle_timeout instead of each being touched in turn.
    if (open.length)
      return go(open.pop(), query)

    if (closed.length)
      return connect(closed.shift(), query)

    // GBrain (#12122): a pool of one connection may be inside a transaction its user opened with a plain BEGIN. Its next
    // statement is sent at once, as in stock, and what other callers have waiting stays behind it.
    if (connections.length === 1 && busy.length && !claimsConnection(query))
      return go(busy.shift(), query)

    queries.push(query)
    claimsConnection(query) || dispatch()
  }

  // GBrain (#13838): the server at this address can't be reached and this pool has no connection to it. Stock gave every
  // statement a dial of its own, each waiting its full connect_timeout behind a pause that grew to 20 s, so one call of
  // several statements took minutes. Here one dial at a time looks for the server and the statements wait for it. In the
  // first OUTAGE_WAIT of an outage they stay through refused dials, so a server that restarts quickly is waited for. After
  // that a failed dial refuses them with its error, as does OUTAGE_WAIT without an answer, and when dials aren't answered
  // at all, what comes within OUTAGE_PAUSE of one is refused at once. None of them was sent. The first dial that gets through serves whoever
  // waits and ends the outage.
  function awaitServer(query) {
    const resting = outage.since === -Infinity && performance.now() - outage.at < OUTAGE_PAUSE
    if (connecting.length ? outwaited : !redial && (resting || !closed.length))
      return refuse(query)
    queries.push(query)
    look(!young())
  }

  // Whoever waits in `queries` while no connection is live has waitTimer running, and with it a dial or the timer of the
  // next one. Every place that could leave someone waiting without either comes through here.
  function look(atOnce) {
    if (ending || !queries.length || connected())
      return
    waitTimer = waitTimer || setTimeout(refuseWaiting, OUTAGE_WAIT)
    if (redial || connecting.length || !closed.length)
      return
    const rest = outage.error && !atOnce ? outage.at + OUTAGE_REDIAL - performance.now() : 0
    rest > 0
      ? redial = setTimeout(() => (redial = null, look()), rest)
      : dial()
  }

  // A dial for whoever waits, not for one statement.
  function dial() {
    outwaited = false
    connect(closed.shift(), { reserve: () => { /* noop */ }, reject: () => { /* noop */ } }, true)
  }

  function stopLooking() {
    clearTimeout(waitTimer)
    clearTimeout(redial)
    waitTimer = redial = null
  }

  function young() {
    return performance.now() - outage.since < OUTAGE_WAIT
  }

  // A pool that never reached its server dials for itself: its first connect is a question of its own.
  function outOfReach() {
    return outage.error && !connected() && (reached || tried)
  }

  function connected() {
    return connections.some(c => c.live && c.queue !== ended)
  }

  function refuse(query) {
    query.reject(outage.error
      ? markOfDatabase(Object.assign(new Error(outage.error.message), outage.error))
      : Errors.connection('CONNECTION_ENDED', options))
  }

  function refuseWaiting() {
    stopLooking()
    // Another pool found the server meanwhile; one that is being ended looks no further.
    if (connected() || !outage.error && !ending)
      return look()
    outwaited = connecting.length > 0
    while (queries.length)
      refuse(queries.shift())
  }

  // GBrain (#13838): a connection whose server doesn't answer a new one either was given up. The idle ones go with it, so
  // the next statement looks for the server instead of waiting on another dead socket.
  function onunreachable(error) {
    outage.error = error
    outage.at = performance.now()
    outage.since = -Infinity
    while (open.length) {
      const c = open.peek()
      move(c, ended)
      c.terminate()
    }
  }

  function dispatch() {
    for (let c; queries.statements && (c = pipelineTarget());)
      go(c, queries.shift(true))
  }

  // GBrain (#12122, #12134): the connection the next statement is pipelined behind, or undefined when it has to wait for
  // one to free up. It is the busy one with the fewest statements waiting, and not one that has stalled.
  //
  // A BEGIN or a reserve() needs a connection with nothing in flight, which one that keeps being given statements never
  // is. So each claim waiting has a connection leave `busy` for `draining`, where it takes nothing new, answers what it
  // has and reaches onopen. Membership of the queue is the only record of it, so a cancelled claim or a closed connection
  // leaves nothing to clear.
  //
  // Whoever holds a connection may be waiting on this very statement. So while one is held, the last connection taking
  // statements is not drained, and a statement always gets a connection if any is busy: a draining one comes back for
  // it, and failing that it goes behind a stalled one.
  function pipelineTarget() {
    const now = performance.now()
        , held = connections.some(c => c.reserved)
        , among = (queue, slow) => connections.filter(c => c.queue === queue && (slow || !stalled(c, now))).sort((a, b) => a.waiting - b.waiting)
        , taking = among(busy)

    if (held && !taking.length)
      return among(draining)[0] || among(busy, true)[0] || among(draining, true)[0]

    const leaving = among(draining).length + among(full).filter(c => !c.reserved).length
    let spare = held || leaving || taking.length > 1
      ? taking.length - 1
      : taking.length

    for (let owed = queries.claims - leaving; owed > 0 && spare > 0; owed--, spare--)
      move(taking.shift(), draining)

    return taking[0]
  }

  // GBrain (#12134): a connection whose current statement has run for 250 ms beyond the network's round trip.
  function stalled(c, now) {
    return c.inflightSince > 0 && now - c.inflightSince > 250 + options.shared.roundTrip
  }

  function go(c, query) {
    return c.execute(query)
      ? move(c, busy)
      : move(c, full)
  }

  function cancel(query) {
    return new Promise((resolve, reject) => {
      query.state
        ? query.active
          ? cancelActive(query, resolve, reject)
          : query.cancelled = { resolve, reject }
        : (
          queries.remove(query),
          query.cancelled = true,
          query.reject(Errors.generic('57014', 'canceling statement due to user request')),
          resolve()
        )
    })
  }

  function cancelActive(query, resolve, reject, delay = 50) {
    Connection(options).cancel(query.state, () => {
      if (!query.active)
        return resolve()
      let waiting = true
      const timer = setTimeout(next, delay)
      Promise.prototype.then.call(query, next, next)
      function next() {
        if (!waiting)
          return
        waiting = false
        clearTimeout(timer)
        query.active
          ? cancelActive(query, resolve, reject, Math.min(delay * 2, 1000))
          : resolve()
      }
    }, reject)
  }

  async function end({ timeout = null } = {}) {
    if (ending)
      return ending

    // GBrain (#13838): with the server out of reach there is no statement to wait for.
    if (timeout !== null && outage.error && !connected()) {
      timeout = 0
      refuseWaiting()
    }
    await 1
    let timer
    return ending = Promise.race([
      new Promise(r => timeout !== null && (timer = setTimeout(destroy, timeout * 1000, r))),
      Promise.all(connections.map(c => c.end()).concat(
        listen.sql ? listen.sql.end({ timeout: 0 }) : [],
        subscribe.sql ? subscribe.sql.end({ timeout: 0 }) : []
      ))
    ]).then(() => clearTimeout(timer))
  }

  async function close() {
    await Promise.all(connections.map(c => c.end()))
  }

  async function destroy(resolve) {
    await Promise.all(connections.map(c => c.terminate()))
    while (queries.length)
      queries.shift().reject(Errors.connection('CONNECTION_DESTROYED', options))
    resolve()
  }

  function connect(c, query, now) {
    move(c, connecting)
    c.connect(query, now)
    return c
  }

  function onend(c) {
    move(c, ended)
  }

  // GBrain (#13838): the statement whose dial failed waits with the others, in a pool that has reached its server before.
  function onunsent(query) {
    if (!reached || ending || connected())
      return false
    query.reserve || queries.push(query)
    return true
  }

  function onlive(initial) {
    stopLooking()
    reached = true
    outwaited = false
    outage.error = null
    // One dial found the server for everyone; the others who waited get theirs now, as whoever has this one may keep it:
    // the first who waits, or the statement it was dialed for.
    for (let more = queries.length - (initial.reserve ? 1 : 0); more-- > 0 && closed.length && !ending;)
      dial()
  }

  // GBrain (#13838): the server is there and refused the connection for a reason of its own (a password, its connection
  // limit). Whoever waits gets that reason from a dial of their own, not the outage's error.
  function onanswered() {
    stopLooking()
    outage.error = null
  }

  function onopen(c, released) {
    if (c.status && c.status !== 73 && (released || options.max !== 1)) // not I
      return poisoned(c)
    if (ending) {
      while (queries.length)
        queries.shift().reject(Errors.connection('CONNECTION_ENDED', options))
      return c.terminate()
    }
    if (queries.length === 0)
      return move(c, open)

    let max = Math.ceil(queries.length / (connecting.length + 1))
      , ready = true
      , executed = false

    while (ready && queries.length && max-- > 0) {
      if (queries.peek().cancelled) {
        queries.shift()
        continue
      }
      if (executed && claimsConnection(queries.peek()))
        break
      const query = queries.shift()
      if (query.reserve) {
        query.reserve(c)
        return dispatch()
      }

      executed = true
      ready = c.execute(query)
    }

    if (!executed)
      return move(c, open)

    ready
      ? move(c, busy)
      : move(c, full)

    // The statements that waited behind this BEGIN may be what its transaction waits on.
    c.reserved && dispatch()
  }

  // GBrain (#6383): a connection the in-flight watchdog retired leaves rotation before its socket closes, so no
  // statement is routed to it in between; onclose then returns it to `closed` like any other dropped connection.
  function onstuck(c, info) {
    c.queue !== ended && move(c, ended)
    try {
      options.onstuck && options.onstuck(info)
    } catch (_) {}
  }

  // GBrain: a connection whose answers no longer match its statements leaves rotation before its socket closes.
  function ondesync(c, info) {
    c.queue !== ended && move(c, ended)
    c.reserved && c.reserved.reject && c.reserved.reject(Errors.generic('CONNECTION_DESYNC', 'The connection was retired: an answer arrived for no statement'))
    try {
      options.ondesync && options.ondesync(info)
    } catch (_) {}
  }

  function poisoned(c) {
    if (c.queue === ended)
      return
    move(c, ended)
    try {
      options.onpoisoned && options.onpoisoned(String.fromCharCode(c.status))
    } catch (_) {}
    c.terminate()
  }

  function onclose(c, e, unreachable) {
    move(c, closed)
    const reservation = c.reserved
    c.reserved = null
    reservation && reservation.reject(e)
    c.onclose && (c.onclose(e), c.onclose = null)
    options.onclose && options.onclose(c.id)
    const lost = unreachable && !connected()
    if (lost) {
      tried = true
      outage.error || (outage.since = unreachable.code === 'CONNECT_TIMEOUT' ? -Infinity : performance.now())
      outage.error = unreachable
      outage.at = performance.now()
    }
    if (ending) {
      while (queries.length)
        queries.shift().reject(Errors.connection('CONNECTION_ENDED', options))
      return
    }
    if (lost && !connecting.length && !young())
      return refuseWaiting()
    if (outOfReach())
      return look()
    if (queries.length) {
      const query = queries.peek()
      connect(c, query.reserve ? query : queries.shift())
    }
  }
}

// GBrain (#13838), all in ms: how long after a failed dial the next one starts for statements that wait, how long after one
// that got no answer a statement is refused without another, and how long a statement waits during an outage.
const OUTAGE_REDIAL = 200
const OUTAGE_PAUSE = 500
const OUTAGE_WAIT = 2000

// GBrain (#13838): what is known about the server at each address, so the pools of one process don't each find out.
const outages = new Map()

function outageAt({ host, port, path, socket }) {
  const key = path || host.map((x, i) => x + ':' + port[i]).join()
  socket || outages.has(key) || outages.set(key, { error: null, at: 0, since: 0 })
  return socket ? { error: null, at: 0, since: 0 } : outages.get(key)
}

const clientSecurityOptions = new Set([
  'ssl', 'sslmode', 'sslrootcert',
  'ssl_min_protocol_version', 'sslminprotocolversion',
  'channel_binding', 'allow_md5_auth'
])
const unsupportedSecurityOptions = [
  'require_auth', 'sslcrl', 'ssl_max_protocol_version', 'sslmaxprotocolversion', 'sslcert', 'sslkey'
]

function parseSecurityOptions(o, query, env) {
  const nonEmpty = v => v === '' ? undefined : v
  for (const key of unsupportedSecurityOptions) {
    if (nonEmpty(o[key]) != null || nonEmpty(query[key]) != null)
      throw new Error('Unsupported Postgres security option: ' + key)
  }

  const urlMode = query.sslmode || query.ssl
  let source = o.ssl != null && o.ssl !== '' ? 'option' : urlMode ? 'url' : env.PGSSLMODE || env.PGSSL ? 'env' : null
  const ssl_explicit = source !== null
  let ssl = source === 'option' ? o.ssl : source === 'url' ? urlMode : env.PGSSLMODE || env.PGSSL || undefined
  if (!(source === 'env' && !env.PGSSLMODE) && (ssl === 'disable' || ssl === 'false'))
    ssl = false

  const sslrootcert = nonEmpty(o.sslrootcert) ?? nonEmpty(query.sslrootcert) ?? nonEmpty(env.PGSSLROOTCERT) ?? null
  if (sslrootcert != null && typeof sslrootcert !== 'string')
    throw new Error('sslrootcert must be a certificate file path or system')
  if (sslrootcert) {
    if (!source)
      source = nonEmpty(o.sslrootcert) != null ? 'option' : nonEmpty(query.sslrootcert) != null ? 'url' : 'env'
    if (sslrootcert === 'system') {
      if (ssl === false || (typeof ssl === 'string' && ssl !== 'verify-full' && ssl !== 'true') || (ssl && typeof ssl === 'object' && ssl.rejectUnauthorized === false))
        throw new Error('sslrootcert=system requires sslmode=verify-full')
      ssl ??= 'verify-full'
    } else if (ssl === undefined || ['require', 'allow', 'prefer'].includes(ssl)) {
      ssl = 'verify-ca'
    }
  }

  const minVersion = nonEmpty(o.ssl_min_protocol_version) ?? nonEmpty(o.sslminprotocolversion)
    ?? nonEmpty(query.ssl_min_protocol_version) ?? nonEmpty(query.sslminprotocolversion) ?? nonEmpty(env.PGSSLMINPROTOCOLVERSION)
  const ssl_min_protocol_version = minVersion ?? 'TLSv1.3'
  if (!['TLSv1.2', 'TLSv1.3'].includes(ssl_min_protocol_version))
    throw new Error('ssl_min_protocol_version must be TLSv1.2 or TLSv1.3')
  const channel_binding = nonEmpty(o.channel_binding) ?? nonEmpty(query.channel_binding) ?? nonEmpty(env.PGCHANNELBINDING) ?? 'prefer'
  if (!['prefer', 'require', 'disable'].includes(channel_binding))
    throw new Error('channel_binding must be prefer, require, or disable')
  const md5 = nonEmpty(o.allow_md5_auth) ?? nonEmpty(query.allow_md5_auth) ?? nonEmpty(env.GBRAIN_PG_ALLOW_MD5_AUTH) ?? false
  if (![true, false, 'true', 'false', '1', '0'].includes(md5))
    throw new Error('allow_md5_auth must be true, false, 1, or 0')
  return { source, ssl_explicit, ssl, sslrootcert, ssl_min_protocol_version, channel_binding, allow_md5_auth: [true, 'true', '1'].includes(md5) }
}

function parseOptions(a, b) {
  if (a && a.shared)
    return a

  const env = process.env // eslint-disable-line
      , o = (!a || typeof a === 'string' ? b : a) || {}
      , { url, multihost } = parseUrl(a)
      , query = [...url.searchParams].reduce((a, [b, c]) => (a[b] = c, a), {})
      , host = o.hostname || o.host || multihost || url.hostname || env.PGHOST || 'localhost'
      , port = o.port || url.port || env.PGPORT || 5432
      , user = o.user || o.username || url.username || env.PGUSERNAME || env.PGUSER || osUsername()

  o.no_prepare && (o.prepare = false)
  'timeout' in o && (console.log('The timeout option is deprecated, use idle_timeout instead'), o.idle_timeout = o.timeout) // eslint-disable-line
  const { ssl, sslrootcert, ssl_min_protocol_version, channel_binding, allow_md5_auth } = parseSecurityOptions(o, query, env)
  let sslrootcert_pem = null
  if ((ssl || typeof o.ssl_for_host === 'function') && sslrootcert && sslrootcert !== 'system') {
    if (typeof fs.readFileSync !== 'function')
      throw new Error('sslrootcert file path is not supported in this runtime')
    sslrootcert_pem = fs.readFileSync(sslrootcert, 'utf8')
    if (!sslrootcert_pem.includes('-----BEGIN CERTIFICATE-----'))
      throw new Error('sslrootcert must contain a PEM certificate')
  }

  const ints = ['idle_timeout', 'connect_timeout', 'max_lifetime', 'max_pipeline', 'transaction_pipeline', 'backoff', 'keep_alive', 'inflight_timeout', 'inflight_max', 'inflight_grace', 'silence_timeout']
  const defaults = {
    max             : globalThis.Cloudflare ? 3 : 10,
    sslnegotiation  : null,
    idle_timeout    : null,
    connect_timeout : 30,
    max_lifetime    : max_lifetime,
    max_pipeline    : 100,
    transaction_pipeline: 0,
    inflight_timeout: null,
    inflight_max    : null,
    inflight_grace  : null,
    silence_timeout : null,
    backoff         : backoff,
    keep_alive      : 60,
    prepare         : true,
    debug           : false,
    fetch_types     : true,
    publications    : 'alltables',
    target_session_attrs: null
  }

  return {
    host            : Array.isArray(host) ? host : host.split(',').map(x => x.split(':')[0]),
    port            : Array.isArray(port) ? port : host.split(',').map(x => parseInt(x.split(':')[1] || port)),
    path            : o.path || host.indexOf('/') > -1 && host + '/.s.PGSQL.' + port,
    database        : o.database || o.db || (url.pathname || '').slice(1) || env.PGDATABASE || user,
    user            : user,
    ssl             : ssl ?? false,
    ssl_for_host    : typeof o.ssl_for_host === 'function' ? o.ssl_for_host : null,
    sslrootcert, sslrootcert_pem, ssl_min_protocol_version, channel_binding, allow_md5_auth,
    pass            : o.pass || o.password || url.password || env.PGPASSWORD || '',
    ...Object.entries(defaults).reduce(
      (acc, [k, d]) => {
        const value = k in o ? o[k] : k in query
          ? (query[k] === 'disable' || query[k] === 'false' ? false : query[k])
          : env['PG' + k.toUpperCase()] || d
        acc[k] = typeof value === 'string' && ints.includes(k)
          ? +value
          : value
        return acc
      },
      {}
    ),
    connection      : {
      application_name: env.PGAPPNAME || 'postgres.js',
      ...o.connection,
      ...Object.entries(query).reduce((acc, [k, v]) => (k in defaults || clientSecurityOptions.has(k) || (acc[k] = v), acc), {})
    },
    types           : o.types || {},
    target_session_attrs: tsa(o, url, env),
    onnotice        : o.onnotice,
    onnotify        : o.onnotify,
    onclose         : o.onclose,
    onpoisoned      : o.onpoisoned,
    onstuck         : o.onstuck,
    onbuilderror    : o.onbuilderror,
    ondesync        : o.ondesync,
    onrecovered     : o.onrecovered,
    onrecoveryfailed: o.onrecoveryfailed,
    shared_types    : o.shared_types === false ? null : o.shared_types instanceof Map ? o.shared_types : new Map(),
    array_types     : o.array_types || null,
    onparameter     : o.onparameter,
    socket          : o.socket,
    transform       : parseTransform(o.transform || { undefined: undefined }),
    parameters      : {},
    shared          : { retries: 0, typeArrayMap: {}, completed: 0, roundTrip: 0 },
    ...mergeUserTypes(o.types)
  }
}

function tsa(o, url, env) {
  const x = o.target_session_attrs || url.searchParams.get('target_session_attrs') || env.PGTARGETSESSIONATTRS
  if (!x || ['read-write', 'read-only', 'primary', 'standby', 'prefer-standby'].includes(x))
    return x

  throw new Error('target_session_attrs ' + x + ' is not supported')
}

function backoff(retries) {
  return (0.5 + Math.random() / 2) * Math.min(3 ** retries / 100, 1)
}

function max_lifetime() {
  return 60 * (30 + Math.random() * 30)
}

function parseTransform(x) {
  return {
    undefined: x.undefined,
    column: {
      from: typeof x.column === 'function' ? x.column : x.column && x.column.from,
      to: x.column && x.column.to
    },
    value: {
      from: typeof x.value === 'function' ? x.value : x.value && x.value.from,
      to: x.value && x.value.to
    },
    row: {
      from: typeof x.row === 'function' ? x.row : x.row && x.row.from,
      to: x.row && x.row.to
    }
  }
}

function parseUrl(url) {
  if (!url || typeof url !== 'string')
    return { url: { searchParams: new Map() } }

  let host = url
  host = host.slice(host.indexOf('://') + 3).split(/[?/]/)[0]
  host = decodeURIComponent(host.slice(host.indexOf('@') + 1))

  const urlObj = new URL(url.replace(host, host.split(',')[0]))

  return {
    url: {
      username: decodeURIComponent(urlObj.username),
      password: decodeURIComponent(urlObj.password),
      host: urlObj.host,
      hostname: urlObj.hostname,
      port: urlObj.port,
      pathname: urlObj.pathname,
      searchParams: urlObj.searchParams
    },
    multihost: host.indexOf(',') > -1 && host
  }
}

// GBrain (#12122): a BEGIN or a reserve(), which needs a connection to itself.
function claimsConnection(query) {
  return !!(query.reserve || query.options && query.options.onexecute)
}

// GBrain (#12122): the pool's wait queue. It hands queries out in order of arrival and counts the statements and the
// claims in it. `shift(true)` takes the oldest statement, ahead of any claim.
function WaitQueue() {
  const statements = Queue()
      , claims = Queue()

  let arrivals = 0

  const next = () => !claims.length || statements.length && statements.peek().arrival < claims.peek().arrival
    ? statements
    : claims

  return {
    get length() { return statements.length + claims.length },
    get statements() { return statements.length },
    get claims() { return claims.length },
    push: x => (x.arrival = arrivals++, (claimsConnection(x) ? claims : statements).push(x)),
    peek: () => next().peek(),
    shift: statement => (statement ? statements : next()).shift(),
    remove: x => (claimsConnection(x) ? claims : statements).remove(x)
  }
}

function osUsername() {
  try {
    return os.userInfo().username // eslint-disable-line
  } catch (_) {
    return process.env.USERNAME || process.env.USER || process.env.LOGNAME  // eslint-disable-line
  }
}
