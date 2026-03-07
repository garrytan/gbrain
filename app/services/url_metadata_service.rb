# frozen_string_literal: true

# Fetches page titles for URLs via parallel HTTP GET requests.
#
# Used by PostSourceFinderService to get real titles for Perplexity citations.
# Follows LinkValidatorService pattern: Concurrent::Promises, per-request + wall timeouts.
#
# Fully defensive — never raises. Returns domain name as fallback for any error.
#
# Usage:
#   UrlMetadataService.fetch(["https://sfchronicle.com/article", "https://nytimes.com/piece"])
#   # => { "https://sfchronicle.com/article" => { title: "SF Housing Crisis...", domain: "sfchronicle.com" },
#   #      "https://nytimes.com/piece" => { title: "nytimes.com", domain: "nytimes.com" } }
#
class UrlMetadataService
  REQUEST_TIMEOUT = 0.5  # 500ms per request — aggressive to stay within budget
  WALL_TIMEOUT = 2       # 2s total for all requests

  def self.fetch(urls)
    new(Array(urls).uniq.compact).fetch
  end

  def initialize(urls)
    @urls = urls
  end

  def fetch
    return {} if @urls.empty?

    futures = @urls.map do |url|
      Concurrent::Promises.future { fetch_title(url) }
    end

    results = {}
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + WALL_TIMEOUT

    futures.zip(@urls).each do |future, url|
      remaining = [deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC), 0].max
      result = future.value(remaining)
      results[url] = result || { title: domain_for(url), domain: domain_for(url) }
    end

    results
  end

  private

  def fetch_title(url)
    uri = URI.parse(url)
    domain = domain_for(url)
    return { title: domain, domain: domain } unless uri.is_a?(URI::HTTP)

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = uri.scheme == "https"
    http.open_timeout = REQUEST_TIMEOUT
    http.read_timeout = REQUEST_TIMEOUT

    request = Net::HTTP::Get.new(uri.request_uri)
    request["User-Agent"] = "GarrysListBot/1.0"

    response = http.request(request)
    return { title: domain, domain: domain } unless response.is_a?(Net::HTTPSuccess)

    html = response.body.to_s.dup.force_encoding("UTF-8")

    title = extract_title(html)
    { title: title.presence || domain, domain: domain }
  rescue => e
    Rails.logger.debug "[UrlMetadataService] #{url}: #{e.class}: #{e.message}"
    { title: domain_for(url), domain: domain_for(url) }
  end

  def extract_title(html)
    # Try og:title first (more descriptive) — match quote types independently
    # to avoid truncation on apostrophes (e.g. "SF's Housing Plan")
    [
      /property\s*=\s*"og:title"\s+content\s*=\s*"([^"]+)"/i,
      /property\s*=\s*'og:title'\s+content\s*=\s*'([^']+)'/i,
      /content\s*=\s*"([^"]+)"\s+property\s*=\s*"og:title"/i,
      /content\s*=\s*'([^']+)'\s+property\s*=\s*'og:title'/i
    ].each { |p| return $1.strip if html =~ p }

    # Fall back to <title>
    return $1.strip if html =~ /<title[^>]*>([^<]+)<\/title>/i

    nil
  end

  def domain_for(url)
    URI.parse(url).host&.sub(/\Awww\./, "") || url
  rescue URI::InvalidURIError
    url
  end
end
