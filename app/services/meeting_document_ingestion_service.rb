# Fetches all available documents for a meeting: agenda, minutes, transcript.
#
# Routes each document to the appropriate handler:
#   - Agenda/Minutes URLs → UrlContentFetcher (handles PDF, HTML automatically)
#   - Transcript → GranicusTranscriptService (for Granicus) or UrlContentFetcher (other)
#
# After fetching, parses the agenda into MeetingAgendaItems via AgendaIngestionService
# and embeds all documents into RAG via ContentIngestionService.
#
# Idempotent: skips any document whose content source is already populated.
#
# Usage:
#   service = MeetingDocumentIngestionService.new(meeting, verbose: true)
#   service.ingest!
#
class MeetingDocumentIngestionService
  include VerboseLogging

  def initialize(meeting, verbose: false)
    @meeting = meeting
    @verbose = verbose
    self.verbose_logging = verbose
  end

  def ingest!
    log "═" * 60
    log "▶ DOCUMENT INGESTION: #{@meeting.title}"
    log "  Office: #{@meeting.office&.title || @meeting.body_name || 'unknown'}"
    log "═" * 60

    ingest_agenda!
    ingest_minutes!
    ingest_transcript!
    parse_agenda!
    embed_in_rag!
  end

  private

  def ingest_agenda!
    return if @meeting.content_source.present? # already has agenda content source
    return unless @meeting.agenda_url.present?

    # Government meeting documents are Bay Area civic content — GL territory.
    newsroom = Newsroom.default

    log "[DocIngestion] Fetching agenda: #{@meeting.agenda_url}"
    source = UrlContentFetcher.fetch(@meeting.agenda_url, verbose: @verbose, newsroom: newsroom)

    # If the fetched content is thin (e.g., JS-rendered page shell), look for a PDF link
    # in the raw content. Common on SFMTA and other gov sites that post agendas as PDFs.
    if source.word_count.to_i < 200 && source.raw_content.present?
      pdf_url = extract_agenda_pdf_url(source.raw_content, @meeting.agenda_url)
      if pdf_url
        log "[DocIngestion]   Content too thin (#{source.word_count} words), following PDF link: #{pdf_url}"
        source = UrlContentFetcher.fetch(pdf_url, verbose: @verbose, newsroom: newsroom)
      end
    end

    @meeting.update!(content_source: source)
    log "[DocIngestion]   → #{source.source_type}, #{source.word_count || 0} words"
  rescue => e
    log "[DocIngestion]   ⚠ Agenda fetch failed: #{e.message}"
  end

  # Extract a PDF URL from thin HTML content. Looks for links containing "agenda"
  # and ending in common PDF patterns (download, .pdf).
  def extract_agenda_pdf_url(html, base_url)
    # Match markdown-style links: [text](url) or HTML href="url"
    links = html.scan(/\[([^\]]*)\]\(([^)]+)\)/) + html.scan(/href=["']([^"']+)["'][^>]*>([^<]*)/i).map(&:reverse)

    pdf_link = links.find do |text, url|
      text_and_url = "#{text} #{url}".downcase
      text_and_url.include?("agenda") && (text_and_url.include?("pdf") || text_and_url.include?("download"))
    end

    return nil unless pdf_link

    url = pdf_link[1]
    # Strip trailing quoted filenames (e.g., `download?inline "MTAB Agenda.pdf"`)
    url = url.split('"').first.strip
    # Resolve relative URLs
    if url.start_with?("/")
      uri = URI.parse(base_url)
      url = "#{uri.scheme}://#{uri.host}#{url}"
    end
    url
  end

  def ingest_minutes!
    return if @meeting.minutes_content_source.present?
    return unless @meeting.minutes_url.present?

    log "[DocIngestion] Fetching minutes: #{@meeting.minutes_url}"
    source = UrlContentFetcher.fetch(@meeting.minutes_url, verbose: @verbose, newsroom: Newsroom.default)
    @meeting.update!(minutes_content_source: source)
    log "[DocIngestion]   → #{source.source_type}, #{source.word_count || 0} words"
  rescue => e
    log "[DocIngestion]   ⚠ Minutes fetch failed: #{e.message}"
  end

  def ingest_transcript!
    return if @meeting.transcript_content_source.present?

    text = fetch_transcript_text
    return if text.blank?

    source = ContentSource.create!(
      newsroom: Newsroom.default,
      source_url: @meeting.transcript_url || "transcript://#{@meeting.office&.slug}/#{@meeting.external_id}",
      source_type: :article,
      title: "Transcript: #{@meeting.title}",
      raw_content: text,
      word_count: text.split.length,
      crawl_status: :crawl_complete,
      last_fetched_at: Time.current
    )
    @meeting.update!(transcript_content_source: source)
    log "[DocIngestion]   → #{text.length} chars, #{text.split.length} words"
  rescue => e
    log "[DocIngestion]   ⚠ Transcript fetch failed: #{e.message}"
  end

  # Try transcript sources in order:
  # 1. transcript_url on the meeting (set by discovery service or manually)
  # 2. Granicus config on the office (if meeting has external_id = clip_id)
  # 3. Give up
  def fetch_transcript_text
    # Option 1: Use discovered transcript_url (could be YouTube, Granicus, HTML, etc.)
    if @meeting.transcript_url.present?
      log "[DocIngestion] Fetching transcript from discovered URL: #{@meeting.transcript_url}"

      # Granicus transcript pages need special handling (HTML stripping, not Firecrawl)
      if URI.parse(@meeting.transcript_url).host&.end_with?(".granicus.com") && @meeting.transcript_url.include?("TranscriptViewer")
        response = Faraday.new { |f| f.options.timeout = 60 }.get(@meeting.transcript_url)
        return strip_granicus_html(response.body) if response.success?
      end

      # Everything else: UrlContentFetcher handles PDF, YouTube, HTML, etc.
      source = UrlContentFetcher.fetch(@meeting.transcript_url, verbose: @verbose, newsroom: Newsroom.default)
      return source.ai_readable_content
    end

    # Option 2: Granicus config on the office
    config = @meeting.office&.meeting_ingestion_sources&.dig("transcript")
    if config&.dig("type") == "granicus" && @meeting.external_id.present?
      log "[DocIngestion] Fetching transcript from Granicus config (view_id: #{config['view_id']})"
      svc = GranicusTranscriptService.new(@meeting.office, verbose: @verbose)
      result = svc.fetch_transcript(@meeting.external_id)

      # Save the Granicus URL so it's citable in Story Finder
      unless @meeting.transcript_url.present?
        granicus_url = "#{config['base_url']}/TranscriptViewer.php?view_id=#{config['view_id']}&clip_id=#{@meeting.external_id}"
        @meeting.update!(transcript_url: granicus_url)
        log "[DocIngestion]   → Saved transcript URL: #{granicus_url}"
      end

      return result[:text]
    end

    log "[DocIngestion] No transcript source available"
    nil
  end

  def strip_granicus_html(html)
    GranicusTranscriptService.strip_transcript_html(html)
  end

  def parse_agenda!
    return unless @meeting.content_source.present?
    return if @meeting.meeting_agenda_items.any?

    log "[DocIngestion] Parsing agenda into items"
    AgendaIngestionService.new(@meeting).ingest!
    log "[DocIngestion]   → #{@meeting.meeting_agenda_items.count} agenda items"
  rescue => e
    log "[DocIngestion]   ⚠ Agenda parsing failed: #{e.message}"
  end

  def embed_in_rag!
    sources = [@meeting.content_source, @meeting.minutes_content_source, @meeting.transcript_content_source].compact

    sources.each do |source|
      next if source.garrylist_worthy == false # explicitly marked not worthy
      source.update!(garrylist_worthy: true) unless source.garrylist_worthy?

      log "[DocIngestion] Embedding #{source.title || source.source_url} into RAG"
      ContentIngestionService.new(source).ingest
    rescue => e
      log "[DocIngestion]   ⚠ RAG embedding failed for #{source.id}: #{e.message}"
    end
  end
end
