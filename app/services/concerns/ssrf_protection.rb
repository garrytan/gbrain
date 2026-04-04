# frozen_string_literal: true

# SSRF protection for services that make outbound HTTP requests to user-provided URLs.
# Blocks requests to private, loopback, link-local, and cloud metadata IP ranges.
#
# ─── Usage ────────────────────────────────────────────────
#
#   class MyService
#     include SsrfProtection
#
#     def fetch(url)
#       validate_url!(url)  # raises ArgumentError if blocked
#       # ... make request
#     end
#
#     # Or use the predicate form:
#     def check(url)
#       return "blocked" unless ssrf_safe_url?(url)
#       # ... make request
#     end
#   end
#
module SsrfProtection
  extend ActiveSupport::Concern

  # RFC 5737 / RFC 6890 private and reserved IP ranges
  BLOCKED_IP_RANGES = [
    IPAddr.new("127.0.0.0/8"),       # loopback
    IPAddr.new("10.0.0.0/8"),        # private
    IPAddr.new("172.16.0.0/12"),     # private
    IPAddr.new("192.168.0.0/16"),    # private
    IPAddr.new("169.254.0.0/16"),    # link-local / AWS metadata
    IPAddr.new("0.0.0.0/8"),         # "this" network
    IPAddr.new("::1/128"),           # IPv6 loopback
    IPAddr.new("fc00::/7"),          # IPv6 unique local
    IPAddr.new("fe80::/10"),         # IPv6 link-local
  ].freeze

  # Raises ArgumentError if URL points to a blocked address.
  def validate_url!(url)
    unless url.match?(/\Ahttps?:\/\//i)
      raise ArgumentError, "Not a valid HTTP/HTTPS URL"
    end

    uri = URI.parse(url)
    hostname = uri.host

    # Reject localhost by name
    if hostname&.match?(/\A(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\z/i)
      raise ArgumentError, "URL points to a blocked address"
    end

    # Resolve DNS and check IP against blocklist
    ip_str = Resolv.getaddress(hostname)
    ip = IPAddr.new(ip_str)
    if BLOCKED_IP_RANGES.any? { |range| range.include?(ip) }
      raise ArgumentError, "URL points to a blocked address"
    end
  rescue Resolv::ResolvError
    raise ArgumentError, "Could not resolve hostname: #{hostname}"
  end

  # Predicate form — returns true if URL is safe, false if blocked.
  def ssrf_safe_url?(url)
    validate_url!(url)
    true
  rescue ArgumentError
    false
  end
end
