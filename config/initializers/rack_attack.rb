# Rack::Attack configuration for rate limiting
# https://github.com/rack/rack-attack

# Enable in production-like environments (production + staging)
Rack::Attack.enabled = !Rails.env.local?

class Rack::Attack
  # Fly.io sets Fly-Client-IP to the real visitor IP.
  # req.ip returns Fly's proxy IP, making all visitors share one bucket.
  def self.real_ip(req)
    req.get_header("HTTP_FLY_CLIENT_IP") || req.ip
  end

  ### Configure Cache ###
  # Use Rails cache for storing rate limit data
  Rack::Attack.cache.store = Rails.cache

  ### IP Blocklist ###
  # Check blocked IPs BEFORE throttle rules. Returns stealth 200 empty body.
  # Allowlist overrides blocks. Fail-open on any error (site stays up).
  blocklist("blocked_ip") do |req|
    ip = real_ip(req)
    if (block_match = IpBlock.match_block(ip))
      IpBlock::HitCounter.increment(block_match.id, ip: ip, user_agent: req.user_agent, path: req.path)
      Rails.logger.info("[Rack::Attack] Blocked #{ip} matching #{block_match.ip_cidr} — #{req.request_method} #{req.path}")
      true
    end
  end

  ### Device Blocklist ###
  # Check blocked device_id cookie BEFORE throttle rules.
  # Catches VPN hoppers who switch IPs but keep the same browser/device cookie.
  # Allowlist overrides blocks. Fail-open on any error (site stays up).
  blocklist("blocked_device") do |req|
    request = ActionDispatch::Request.new(req.env)
    device_id = request.cookie_jar.signed[CookieNames.device_id]
    if device_id.present? && (block_match = DeviceBlock.match_block(device_id))
      DeviceBlock::HitCounter.increment(block_match.id, device_id: device_id, user_agent: req.user_agent, path: req.path)
      Rails.logger.info("[Rack::Attack] Blocked device #{device_id.first(8)}... matching block ##{block_match.id} — #{req.request_method} #{req.path}")
      true
    end
  end

  # Stealth response for blocked IPs/devices — 200 OK with empty body.
  # Avoids tipping off attackers that they've been detected.
  self.blocklisted_responder = lambda do |_request|
    [200, { "Content-Type" => "text/html", "Content-Length" => "0" }, [""]]
  end

  ### Throttle Spammy Clients ###
  # Block requests from a single IP that exceed 1000 requests per 5 minutes
  # Very generous - only catches aggressive scrapers/bots, not real users
  throttle("req/ip", limit: 1000, period: 5.minutes) do |req|
    real_ip(req) unless req.path.start_with?("/assets", "/up", "/csp-violations")
  end

  ### Prevent Brute-Force Login Attacks ###
  # Throttle POST requests to /session by IP address
  throttle("logins/ip", limit: 5, period: 20.seconds) do |req|
    real_ip(req) if req.path == "/session" && req.post?
  end

  # Throttle POST requests to /session by email
  throttle("logins/email", limit: 5, period: 60.seconds) do |req|
    if req.path == "/session" && req.post?
      # Normalize email to prevent case-based bypasses
      req.params.dig("email_address")&.to_s&.downcase&.strip
    end
  end

  ### Signup Rate Limiting ###
  # Limit signups to 5 per hour per IP
  throttle("signups/ip", limit: 5, period: 1.hour) do |req|
    real_ip(req) if req.path == "/registration" && req.post?
  end

  # Limit email capture to 10 per hour per IP
  throttle("email_capture/ip", limit: 10, period: 1.hour) do |req|
    real_ip(req) if req.path == "/join" && req.post?
  end

  ### Chat API Rate Limiting ###
  # Limit chat messages to 20 per minute per IP
  throttle("chat/ip", limit: 20, period: 1.minute) do |req|
    real_ip(req) if req.path.include?("/chat/") && req.path.include?("/messages") && req.post?
  end

  # Limit chat messages to 30 per minute per user (via session cookie)
  throttle("chat/user", limit: 30, period: 1.minute) do |req|
    if req.path.include?("/chat/") && req.path.include?("/messages") && req.post?
      req.cookies[CookieNames.session.to_s]
    end
  end

  ### Invite Code Brute Force ###
  # Limit invite code attempts to 10 per hour per IP
  throttle("invite/ip", limit: 10, period: 1.hour) do |req|
    real_ip(req) if req.path == "/invite" && req.post?
  end

  ### Check Email (Magic Link Login) ###
  # Limit email checks to 3 per minute per IP
  throttle("check_email/ip", limit: 3, period: 1.minute) do |req|
    real_ip(req) if req.path == "/auth/check_email" && req.post?
  end

  ### Magic Link Send ###
  # Limit magic link sends to 5 per hour per IP
  throttle("magic_link/ip", limit: 5, period: 1.hour) do |req|
    real_ip(req) if req.path == "/auth/magic_link" && req.post?
  end

  ### Password Reset ###
  # Limit password reset requests to 5 per hour per IP
  throttle("password_reset/ip", limit: 5, period: 1.hour) do |req|
    real_ip(req) if req.path == "/passwords" && req.post?
  end

  ### Device Fingerprint ###
  # Limit fingerprint submissions to 5 per minute per IP
  throttle("fingerprint/ip", limit: 5, period: 1.minute) do |req|
    real_ip(req) if req.path == "/device_fingerprints" && req.post?
  end

  ### CSP Violation Reports ###
  # Browsers can send many CSP reports from extensions — cap at 10/min per IP
  throttle("csp/ip", limit: 10, period: 1.minute) do |req|
    real_ip(req) if req.path == "/csp-violations" && req.post?
  end

  ### Custom Response ###
  # Return a custom response for throttled requests
  # Serve a branded HTML page for browsers, JSON for API clients
  self.throttled_responder = lambda do |request|
    match_data = request.env["rack.attack.match_data"]
    now = match_data[:epoch_time]
    retry_after = match_data[:period] - (now % match_data[:period])

    if request.env["HTTP_ACCEPT"]&.include?("text/html")
      # Rack::Attack runs as middleware, BEFORE Rails routing — we can't
      # easily reach into ErrorsController + outlet view path from here.
      # Serve a tiny brand-neutral page. Direct hits to GET /429 still go
      # through ErrorsController#too_many_requests and render the outlet-
      # aware version. The throttled-response path (this) is the rare
      # case where a single page intentionally bypasses outlet branding.
      html = <<~HTML
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>Slow down</title>
            <meta name="viewport" content="initial-scale=1, width=device-width">
            <meta name="robots" content="noindex, nofollow">
            <style>
              body { font-family: -apple-system, system-ui, sans-serif; display: grid; place-items: center; min-height: 100dvh; margin: 0; padding: 1.5rem; color: #2F2C27; background: #F5F3F0; }
              main { max-width: 28rem; text-align: center; }
              h1 { font-size: 1.5rem; margin: 0 0 0.5rem; }
              p { color: #6B6355; margin: 0; }
              @media (prefers-color-scheme: dark) {
                body { background: #2F2C27; color: #E2DFDA; }
                p { color: #B5B0A9; }
              }
            </style>
          </head>
          <body>
            <main>
              <h1>Slow down</h1>
              <p>You're hitting us a little fast. Wait a moment and try again.</p>
            </main>
          </body>
        </html>
      HTML
      [
        429,
        {
          "Content-Type" => "text/html",
          "Retry-After" => retry_after.to_s
        },
        [html]
      ]
    else
      [
        429,
        {
          "Content-Type" => "application/json",
          "Retry-After" => retry_after.to_s
        },
        [{ error: "Rate limit exceeded. Try again in #{retry_after} seconds." }.to_json]
      ]
    end
  end
end

# Log throttled requests and track counts in Redis for daily block report
ActiveSupport::Notifications.subscribe("throttle.rack_attack") do |_name, _start, _finish, _id, payload|
  req = payload[:request]
  ip = req.get_header("HTTP_FLY_CLIENT_IP") || req.ip
  Rails.logger.warn("[Rack::Attack] Throttled #{req.env['rack.attack.match_discriminator']} " \
                    "#{req.request_method} #{req.path} from #{ip}")

  # Track throttle counts in Redis for block candidate detection (daily report).
  # Uses hourly keys (matching HitCounter pattern) for precise 24h windows.
  begin
    REDIS_POOL.with do |r|
      hour_key = Time.current.strftime("%Y-%m-%d:%H")
      key = "ip_block:throttle_counts:#{hour_key}"
      r.hincrby(key, ip, 1)
      r.expire(key, 172_800) # 48h TTL
    end
  rescue => e
    Rails.logger.error("[Rack::Attack] Failed to log throttle to Redis: #{e.class}")
  end
end
