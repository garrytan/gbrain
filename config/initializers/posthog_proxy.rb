# Insert PostHog proxy middleware after Rack::Attack so proxy requests
# are still rate-limited (prevents abuse as open relay to PostHog).
# Must be in an initializer because Rack::Attack is auto-inserted by its Railtie
# after config/application.rb loads.
require_relative "../../lib/posthog_proxy_middleware"
Rails.application.config.middleware.insert_after Rack::Attack, PosthogProxyMiddleware
