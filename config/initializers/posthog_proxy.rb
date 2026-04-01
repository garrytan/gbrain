# Move Rack::Attack to the top of the middleware stack so IP/device blocks
# reject requests before logging, sessions, or DB queries run.
# Rack::Attack is auto-inserted at the bottom by its Railtie — move it up.
Rails.application.config.middleware.move_before ActionDispatch::HostAuthorization, Rack::Attack

# Insert PostHog proxy middleware after Rack::Attack so proxy requests
# are still rate-limited (prevents abuse as open relay to PostHog).
require_relative "../../lib/posthog_proxy_middleware"
Rails.application.config.middleware.insert_after Rack::Attack, PosthogProxyMiddleware
