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

  ### Throttle Spammy Clients ###
  # Block requests from a single IP that exceed 1500 requests per 5 minutes
  # Very generous - only catches aggressive scrapers/bots, not real users
  throttle("req/ip", limit: 1500, period: 5.minutes) do |req|
    real_ip(req) unless req.path.start_with?("/assets", "/up", "/health", "/csp-violations")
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
      html = File.read(Rails.root.join("public/429.html"))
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

# Log throttled requests in production
ActiveSupport::Notifications.subscribe("throttle.rack_attack") do |_name, _start, _finish, _id, payload|
  req = payload[:request]
  ip = req.get_header("HTTP_FLY_CLIENT_IP") || req.ip
  Rails.logger.warn("[Rack::Attack] Throttled #{req.env['rack.attack.match_discriminator']} " \
                    "#{req.request_method} #{req.path} from #{ip}")
end
