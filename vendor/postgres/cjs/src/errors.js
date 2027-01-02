const PostgresError = module.exports.PostgresError = class PostgresError extends Error {
  constructor(x) {
    super(x.message)
    this.name = this.constructor.name
    Object.assign(this, x)
  }
}

const Errors = module.exports.Errors = {
  connection,
  postgres,
  generic,
  notSupported
}

// GBrain: marks an error the database or its connection raised, so that a caller can tell it from another service's by where
// it came from and not by its words. Raw socket and TLS errors are marked where the connection receives them.
const ofDatabase = Symbol.for('gbrain.ofDatabase')
module.exports.markOfDatabase = markOfDatabase
function markOfDatabase(error) {
  error && typeof error === 'object' && Object.isExtensible(error) && Object.defineProperty(error, ofDatabase, { value: true })
  return error
}

function connection(x, options, socket) {
  const { host, port } = socket || options
  const error = Object.assign(
    new Error(('write ' + x + ' ' + (options.path || (host + ':' + port)))),
    {
      code: x,
      errno: x,
      address: options.path || host
    }, options.path ? {} : { port: port }
  )
  Error.captureStackTrace(error, connection)
  return markOfDatabase(error)
}

function postgres(x) {
  const error = new PostgresError(x)
  Error.captureStackTrace(error, postgres)
  return markOfDatabase(error)
}

function generic(code, message) {
  const error = Object.assign(new Error(code + ': ' + message), { code })
  Error.captureStackTrace(error, generic)
  return markOfDatabase(error)
}

/* c8 ignore next 10 */
function notSupported(x) {
  const error = Object.assign(
    new Error(x + ' (B) is not supported'),
    {
      code: 'MESSAGE_NOT_SUPPORTED',
      name: x
    }
  )
  Error.captureStackTrace(error, notSupported)
  return markOfDatabase(error)
}
