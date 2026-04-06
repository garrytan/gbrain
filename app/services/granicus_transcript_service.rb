# Fetches meeting transcripts from Granicus government TV platforms.
#
# Accepts an Office object (reads config from meeting_ingestion_sources),
# an Office slug string, or a legacy symbol key for backward compatibility.
#
# URL pattern (same across all Granicus instances):
#   Meeting list: ViewPublisher.php?view_id={VIEW_ID}
#   Transcript:   TranscriptViewer.php?view_id={VIEW_ID}&clip_id={CLIP_ID}
#
# Usage:
#   # From Office object (preferred):
#   service = GranicusTranscriptService.new(office, verbose: true)
#
#   # From Office slug:
#   service = GranicusTranscriptService.new("sf-board-of-supervisors", verbose: true)
#
#   meetings = service.list_meetings(limit: 5)
#   transcript = service.fetch_transcript("52067")
#
class GranicusTranscriptService
  include VerboseLogging

  GRANICUS_HOST_PATTERN = /\A[a-z0-9-]+\.granicus\.com\z/i

  # Legacy lookup — maps old symbol keys to Office slugs for backward compat
  LEGACY_SLUGS = {
    bos: "sf-board-of-supervisors", budget: "sf-budget-finance",
    planning: "sf-planning-commission", police: "sf-police-commission",
    land_use: "sf-land-use", rules: "sf-rules-committee",
    govt_audit: "sf-govt-audit", mayor: "sf-mayor",
  }.freeze

  def initialize(office_or_key, verbose: false)
    @office = resolve_office(office_or_key)
    @config = @office.meeting_ingestion_sources&.dig("transcript") || {}
    @base_url = @config["base_url"]
    raise ArgumentError, "No base_url configured for office #{@office.slug}" unless @base_url.present?
    validate_granicus_url!(@base_url)
    @verbose = verbose
    self.verbose_logging = verbose
  end

  def body_name
    @office.title
  end

  def view_id
    @config["view_id"]
  end

  def office
    @office
  end

  # Fetches the list of recent meetings from the Granicus publisher page.
  # Returns array of hashes: [{clip_id:, date:, title:, duration:}]
  def list_meetings(limit: 10)
    url = "#{@base_url}/ViewPublisher.php?view_id=#{view_id}"
    log "[GranicusTranscript] Fetching meeting list from #{url}"

    response = http_client.get(url)
    raise "Granicus returned #{response.status} for #{url}" unless response.success?

    meetings = parse_meeting_list(response.body)
    log "[GranicusTranscript] Found #{meetings.length} meetings"

    meetings.first(limit)
  end

  # Fetches and cleans a transcript for a specific clip_id.
  # Returns hash: {text:, clip_id:, char_count:, word_count:}
  def fetch_transcript(clip_id)
    url = "#{@base_url}/TranscriptViewer.php?view_id=#{view_id}&clip_id=#{clip_id}"
    log "[GranicusTranscript] Fetching transcript from #{url}"

    response = http_client.get(url)
    raise "Granicus returned #{response.status} for transcript clip_id=#{clip_id}" unless response.success?

    text = self.class.clean_granicus_html(response.body)
    log "[GranicusTranscript] Transcript: #{text.length} chars, #{text.split.length} words"

    { text: text, clip_id: clip_id.to_s, char_count: text.length, word_count: text.split.length }
  end

  private

  def http_client
    @http_client ||= Faraday.new do |f|
      f.options.timeout = 60
      f.options.open_timeout = 15
      f.adapter Faraday.default_adapter
    end
  end

  # Parse the Granicus publisher page HTML to extract meeting entries.
  # Each meeting row has links with clip_id in the URL.
  def parse_meeting_list(html)
    meetings = []
    seen_clip_ids = Set.new

    # Strategy: find each clip_id, then look backward in the HTML for the date
    # Granicus puts date in a <td class="listItem"> before the clip_id link
    html.scan(/clip_id=(\d+)/).flatten.each do |clip_id|
      next if seen_clip_ids.include?(clip_id)
      seen_clip_ids << clip_id

      meeting = { clip_id: clip_id }

      # Look backward from the clip_id for date context (within ~1000 chars)
      pos = html.index("clip_id=#{clip_id}")
      context = pos ? html[[pos - 1000, 0].max..pos + 200] : ""

      # SF format: MM/DD/YY (e.g., 03/24/26)
      if (date_match = context.match(%r{(\d{2}/\d{2}/\d{2})}))
        meeting[:date] = date_match[1]
      end

      # Santa Monica format: "Month DD, YYYY" (e.g., March 24, 2026)
      if meeting[:date].nil? && (date_match = context.match(/((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s*\d{4})/))
        meeting[:date] = date_match[1]
      end

      # Duration: XXh XXm (with possible &nbsp;)
      context_decoded = context.gsub("&nbsp;", " ")
      if (dur_match = context_decoded.match(/(\d+h\s*\d+m|\d+:\d+:\d+)/))
        meeting[:duration] = dur_match[1]
      end

      meeting[:title] = "#{body_name} — #{meeting[:date] || 'Unknown date'}"
      meetings << meeting
    end

    meetings
  end

  # Strip HTML tags and clean up Granicus transcript text.
  def self.strip_transcript_html(html)
    clean_granicus_html(html)
  end

  def self.clean_granicus_html(html)
    text = html.dup
    # Remove script and style blocks
    text.gsub!(/<script[^>]*>.*?<\/script>/mi, "")
    text.gsub!(/<style[^>]*>.*?<\/style>/mi, "")
    # Replace HTML tags with newlines
    text.gsub!(/<[^>]+>/, "\n")
    # Decode common HTML entities
    text.gsub!("&amp;", "&")
    text.gsub!("&lt;", "<")
    text.gsub!("&gt;", ">")
    text.gsub!("&quot;", '"')
    text.gsub!("&apos;", "'")
    text.gsub!(/&[a-zA-Z]+;/, " ")
    # Collapse whitespace
    text.gsub!(/\n\s*\n/, "\n")
    text.strip!

    # Find where the actual transcript starts (skip page boilerplate)
    lines = text.split("\n")
    transcript_lines = []
    started = false
    lines.each do |line|
      line = line.strip
      if !started && (line.match?(/GOOD (AFTERNOON|MORNING|EVENING)/) || line.match?(/WELCOME TO THE/) || line.match?(/CALL THE ROLL/))
        started = true
      end
      transcript_lines << line if started && line.length > 3
    end

    # If we couldn't find a start marker, return everything after the first 20 lines (skip header)
    if transcript_lines.empty?
      transcript_lines = lines.drop(20).select { |l| l.strip.length > 3 }
    end

    transcript_lines.join("\n")
  end

  def validate_granicus_url!(url)
    host = URI.parse(url).host
    unless host&.match?(GRANICUS_HOST_PATTERN)
      raise ArgumentError, "Invalid Granicus URL: #{url} (host must match *.granicus.com)"
    end
  end

  def resolve_office(office_or_key)
    case office_or_key
    when Office
      office_or_key
    when Symbol
      slug = LEGACY_SLUGS.fetch(office_or_key) { raise ArgumentError, "Unknown body key: #{office_or_key}" }
      Office.find_by!(slug: slug)
    when String
      Office.find_by!(slug: office_or_key)
    else
      raise ArgumentError, "Expected Office, String slug, or Symbol key, got #{office_or_key.class}"
    end
  end
end
