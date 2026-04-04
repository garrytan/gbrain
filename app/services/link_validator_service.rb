# Validates URL reachability via parallel HTTP HEAD requests.
#
# Used by FactCheckService during the parallel blast phase to verify
# that existing links in the post body are still reachable.
#
# Features:
# - Parallel HEAD requests via Concurrent::Promises
# - Per-request timeout (5s) and wall timeout (15s)
# - Returns reachability status per URL (not content)
#
# Usage:
#   results = LinkValidatorService.validate(["https://...", "https://..."])
#   results # => { "https://..." => { reachable: true, status: 200 }, ... }
#
class LinkValidatorService
  include VerboseLogging
  include SsrfProtection

  REQUEST_TIMEOUT = 5   # seconds per HEAD request
  WALL_TIMEOUT = 15     # seconds total for all requests

  def self.validate(urls)
    new(urls).validate
  end

  def initialize(urls)
    @urls = Array(urls).uniq.compact
  end

  def validate
    return {} if @urls.empty?

    futures = @urls.map do |url|
      Concurrent::Promises.future do
        check_url(url)
      end
    end

    results = {}
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + WALL_TIMEOUT

    futures.zip(@urls).each do |future, url|
      remaining = [deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC), 0].max
      result = future.value(remaining)
      results[url] = result || { reachable: false, status: nil, error: "timeout" }
    end

    results
  end

  private

  def check_url(url)
    uri = URI.parse(url)
    return { reachable: false, status: nil, error: "invalid_uri" } unless uri.is_a?(URI::HTTP)

    # SSRF protection — block private/internal IPs explicitly (not relying on rescue)
    unless ssrf_safe_url?(url)
      return { reachable: false, status: nil, error: "blocked_address" }
    end

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = uri.scheme == "https"
    http.open_timeout = REQUEST_TIMEOUT
    http.read_timeout = REQUEST_TIMEOUT

    response = http.request_head(uri.request_uri)
    status = response.code.to_i

    { reachable: status < 400, status: status }
  rescue => e
    { reachable: false, status: nil, error: e.class.name }
  end
end
