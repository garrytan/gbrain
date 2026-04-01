# Normalize client IP from Fly.io's Fly-Client-IP header at the very top
# of the stack, so every middleware sees the real client IP in REMOTE_ADDR.
require_relative "../../lib/fly_client_ip_middleware"
Rails.application.config.middleware.insert_before 0, FlyClientIpMiddleware

# Move Rack::Attack early in the middleware stack so IP/device blocks
# reject requests before logging, sessions, or DB queries run.
# Must be AFTER ActionDispatch::Executor so Rails autoloading works
# (IpBlock model needs to be loadable in the blocklist lambda).
Rails.application.config.middleware.move_after ActionDispatch::Executor, Rack::Attack

# Insert PostHog proxy middleware after Rack::Attack so proxy requests
# are still rate-limited (prevents abuse as open relay to PostHog).
require_relative "../../lib/posthog_proxy_middleware"
Rails.application.config.middleware.insert_after Rack::Attack, PosthogProxyMiddleware
