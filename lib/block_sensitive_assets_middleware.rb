require "rack/utils"

# Block requests for source-like or structurally-revealing files under /assets/.
#
# THIS IS THE ONLY DEFENSIVE LAYER. Propshaft 1.x cannot subdirectory-exclude
# files (see config/initializers/assets.rb for the long version). We tried
# `config.assets.excluded_paths << "app/javascript/react"` and it does nothing
# because Rails 8 adds `app/javascript/` itself as the load path, not its
# subdirs. So Propshaft still indexes every `.tsx`, `.ts`, and `test_mocks/*`
# file — this middleware is the sole reason those URLs don't serve in
# production. Do not remove it without first doing the P3 "move raw-served JS
# out of app/javascript/" refactor tracked in TODOS.md.
#
# Blocks all HTTP methods (not just GET/HEAD) — method-whitelisting is a weak
# posture for security middleware. The `m` flag on the regex makes `.` cross
# newlines so an embedded `\n` in PATH_INFO can't bypass via `.*`.
#
# IMPORTANT — percent-decode before matching. `ActionDispatch::Static` and
# `Rack::Files` decode the path before disk lookup. If we matched raw
# PATH_INFO, an attacker could request `/assets/ChatApp%2Etsx` or
# `/assets/test_mocks%2Factioncable.js` — the regex misses (sees `%2E` /
# `%2F`, not `.` / `/`), the request falls through, and Rails serves the
# decoded file. We unescape locally for matching only; PATH_INFO in `env`
# is left unmodified for downstream middleware.
#
# 404 response carries `content-length: 0` for Rack 3 strictness and
# `cache-control: no-store` so CDNs/proxies don't cache the block — if the
# regex is ever loosened, the cached 404 won't outlive the deploy.
#
# Must run before any static-file middleware (ActionDispatch::Static /
# Rack::Files) so Falcon's static-file serving never sees these requests.
# Registration is in config/initializers/middleware_stack.rb.
class BlockSensitiveAssetsMiddleware
  BLOCKED_PATTERN = %r{
    \A/assets/                  # only inside /assets/
    (?:                         # one of:
      .*\.manifest\.json\z      #   any *.manifest.json (Propshaft manifest)
      | .*\.map\z               #   any *.map (source map with embedded source)
      | .*\.tsx\z               #   any *.tsx (raw TypeScript JSX)
      | .*\.ts\z                #   any *.ts (raw TypeScript, including *.test.ts)
      | test_mocks/.*           #   anything under /assets/test_mocks/ (vitest mocks)
    )
  }ixm

  BLOCKED_HEADERS = {
    "content-type" => "text/plain",
    "content-length" => "0",
    "cache-control" => "no-store"
  }.freeze

  def initialize(app)
    @app = app
  end

  def call(env)
    path = env["PATH_INFO"]
    return [404, BLOCKED_HEADERS.dup, []] if path && BLOCKED_PATTERN.match?(decode_path(path))

    @app.call(env)
  end

  private

  # Percent-decode the path so encoded `.` (`%2E`) and `/` (`%2F`) can't
  # smuggle a sensitive file past the regex. `Rack::Utils.unescape_path`
  # raises on invalid encoding; we rescue and fall back to the raw path
  # (regex still gets a shot; worst case we pass through and a malformed
  # request reaches Rails, which is the status quo without this middleware).
  def decode_path(path)
    Rack::Utils.unescape_path(path)
  rescue ArgumentError
    path
  end
end
