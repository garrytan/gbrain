# Normalize client IP from Fly.io's Fly-Client-IP header at the very top
# of the stack, so every middleware sees the real client IP in REMOTE_ADDR.
require_relative "../../lib/fly_client_ip_middleware"
Rails.application.config.middleware.insert_before 0, FlyClientIpMiddleware

# Block source-like and structurally-revealing files under /assets/
# (`.manifest.json`, `.map`, `.tsx`, `.ts`, `test_mocks/*`). Sole defensive
# layer — Propshaft 1.x cannot subdirectory-exclude these files (see
# config/initializers/assets.rb for why). Sits right after
# FlyClientIpMiddleware — well before any static-file middleware
# (ActionDispatch::Static), so Falcon never serves these paths from disk.
require_relative "../../lib/block_sensitive_assets_middleware"
Rails.application.config.middleware.insert_after FlyClientIpMiddleware, BlockSensitiveAssetsMiddleware

# Move Rack::Attack early in the middleware stack so IP/device blocks
# reject requests before logging, sessions, or DB queries run.
# Must be AFTER ActionDispatch::Executor so Rails autoloading works
# (IpBlock model needs to be loadable in the blocklist lambda).
Rails.application.config.middleware.move_after ActionDispatch::Executor, Rack::Attack
