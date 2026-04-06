# Discovers agenda, minutes, and transcript URLs for a meeting using LLM-guided web search.
#
# Takes a Meeting record with a title, date, and office. Searches the web
# (via Exa) for each document type, validates the URLs, and populates the
# meeting record.
#
# Works for any government body in any city — the LLM constructs search queries
# based on the meeting's office name, jurisdiction, and date.
#
# For transcripts, searches for: video recordings (YouTube, Granicus), official
# transcripts, and meeting recordings. UrlContentFetcher handles whatever it
# finds (YouTube → transcript service, HTML → Firecrawl, PDF → Mistral OCR).
#
# Usage:
#   service = MeetingDocumentDiscoveryService.new(meeting, verbose: true)
#   service.discover!
#   meeting.reload
#   meeting.agenda_url      # => "https://sfbos.org/meeting/agenda/2026/bag032426_agenda"
#   meeting.minutes_url     # => "https://sfbos.org/meeting/minutes/2026/bag032426_minutes"
#   meeting.transcript_url  # => "https://www.youtube.com/watch?v=..." or Granicus URL
#
class MeetingDocumentDiscoveryService
  include VerboseLogging

  PRIVATE_IP_RANGES = [
    IPAddr.new("10.0.0.0/8"), IPAddr.new("172.16.0.0/12"),
    IPAddr.new("192.168.0.0/16"), IPAddr.new("127.0.0.0/8"),
    IPAddr.new("169.254.0.0/16"), IPAddr.new("0.0.0.0/8"),
  ].freeze

  def initialize(meeting, exa: nil, adapter: nil, verbose: false)
    @meeting = meeting
    @office = meeting.office
    @exa = exa || ExaService.new(verbose: verbose)
    @adapter = adapter || AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  def discover!
    log "═" * 60
    log "▶ DOCUMENT DISCOVERY: #{@meeting.title}"
    log "  Office: #{@office&.title || @meeting.body_name}"
    log "  Date: #{meeting_date_str}"
    log "═" * 60

    discover_document!(:agenda_url, "agenda") unless @meeting.agenda_url.present?
    discover_document!(:minutes_url, "minutes") unless @meeting.minutes_url.present?
    discover_transcript! unless @meeting.transcript_url.present?
  end

  private

  def discover_document!(url_column, document_type)
    log "[DocDiscovery] Searching for #{document_type}..."
    url = search_and_extract_url(document_type: document_type)

    if url
      @meeting.update!(url_column => url)
      log "[DocDiscovery]   → Found: #{url}"
    else
      log "[DocDiscovery]   → No #{document_type} URL found"
    end
  end

  def discover_transcript!
    log "[DocDiscovery] Searching for transcript/recording..."
    url = search_and_extract_url(document_type: "transcript OR meeting video OR meeting recording")

    if url
      @meeting.update!(transcript_url: url)
      log "[DocDiscovery]   → Found: #{url}"
    else
      log "[DocDiscovery]   → No transcript URL found"
    end
  end

  def search_and_extract_url(document_type:)
    body_name = @office&.title || @meeting.body_name
    jurisdiction = @office&.jurisdiction&.name || "San Francisco"

    query = "#{jurisdiction} #{body_name} #{document_type} #{meeting_date_str}"
    log "[DocDiscovery]   Query: #{query}"

    results = @exa.search(
      query: query,
      num_results: 5,
      category: "government",
      start_date: (@meeting.starts_at || 1.month.ago) - 7.days
    )

    if results.empty?
      # Retry with broader search
      results = @exa.search(query: query, num_results: 5)
    end

    return nil if results.empty?

    log "[DocDiscovery]   #{results.length} search results"

    # Ask LLM to pick the best URL
    pick_best_url(results, document_type, body_name)
  rescue ExaService::Error => e
    log "[DocDiscovery]   ⚠ Search failed: #{e.message}"
    nil
  end

  def pick_best_url(results, document_type, body_name)
    results_text = results.each_with_index.map do |r, i|
      "[#{i + 1}] #{r[:title]}\n    URL: #{r[:url]}\n    Date: #{r[:published_date]}"
    end.join("\n\n")

    response = @adapter.chat(
      messages: [{
        role: "user",
        content: <<~PROMPT
          I need the official #{document_type} document for this government meeting:
          Body: #{body_name}
          Date: #{meeting_date_str}

          Here are web search results. Pick the one that is most likely the official
          #{document_type} document (PDF or HTML page from the government body's website).

          #{results_text}

          Return ONLY the URL, nothing else. If none of the results are the official
          #{document_type}, return "NONE".
        PROMPT
      }],
      max_tokens: 256
    )

    url = response[:content].to_s.strip
    return nil if url == "NONE" || url.blank?

    # Clean up — LLM sometimes wraps in quotes or adds explanation
    url = url.match(%r{https?://[^\s"'<>]+})&.[](0)
    return nil unless url

    # Validate URL is reachable
    if validate_url(url)
      url
    else
      log "[DocDiscovery]   ⚠ URL validation failed: #{url}"
      nil
    end
  end

  def validate_url(url)
    uri = URI.parse(url)
    return false unless uri.host.present?

    # SSRF protection: reject private/internal IPs
    begin
      addr = IPAddr.new(Resolv.getaddress(uri.host))
      return false if PRIVATE_IP_RANGES.any? { |range| range.include?(addr) }
    rescue Resolv::ResolvError
      return false
    end

    conn = Faraday.new do |f|
      f.options.timeout = 10
      f.options.open_timeout = 5
    end
    response = conn.head(url)

    # Follow redirects manually (up to 3 hops), checking each destination for SSRF
    redirect_count = 0
    while response.status.in?(300..399) && redirect_count < 3
      location = response.headers["location"]
      break unless location.present?
      location = URI.join(url, location).to_s # handle relative redirects
      redirect_uri = URI.parse(location)
      begin
        redirect_addr = IPAddr.new(Resolv.getaddress(redirect_uri.host))
        return false if PRIVATE_IP_RANGES.any? { |range| range.include?(redirect_addr) }
      rescue Resolv::ResolvError
        return false
      end
      url = location
      response = conn.head(url)
      redirect_count += 1
    end

    return true if response.status.in?(200..299)
    # Retry with GET if HEAD returns 405/403 (some gov sites don't support HEAD)
    if response.status.in?([405, 403])
      response = conn.get(url) { |req| req.headers["Range"] = "bytes=0-0" }
      return response.status.in?(200..299) || response.status == 206
    end
    false
  rescue Faraday::Error, URI::InvalidURIError
    false
  end

  def meeting_date_str
    @meeting.starts_at&.strftime("%B %d, %Y") || @meeting.title
  end
end
