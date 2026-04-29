# frozen_string_literal: true

# Parses a unified textarea containing text samples and URLs,
# creates ContentSource records, and enqueues analysis jobs.
#
# Usage:
#   VoiceSampleIngester.new(voice, "Here's my writing...\nhttps://example.com/article").ingest!
class VoiceSampleIngester
  class IngestError < StandardError; end

  MAX_SOURCES_PER_VOICE = 20
  MAX_ZIP_SIZE = 10.megabytes
  MAX_ENTRY_SIZE = 1.megabyte

  def initialize(voice, raw_input = nil)
    @voice = voice
    @raw_input = raw_input
  end

  # Returns array of created ContentSource records.
  def ingest!
    raise IngestError, "No samples provided" if @raw_input.blank?

    urls, text_lines = parse_input
    raise IngestError, "No samples provided" if urls.empty? && text_lines.empty?

    existing_count = @voice.extraction_bundle&.content_bundle_items&.count.to_i
    existing_urls = @voice.extraction_bundle&.content_bundle_items
      &.joins(:content_source)&.pluck("content_sources.source_url")&.to_set || Set.new
    genuinely_new_urls = urls.reject { |u| existing_urls.include?(ContentSource.canonicalize_url(u)) }
    new_count = genuinely_new_urls.length + (text_lines.any? ? 1 : 0)
    if existing_count + new_count > MAX_SOURCES_PER_VOICE
      raise IngestError, "Maximum #{MAX_SOURCES_PER_VOICE} sources per voice (currently #{existing_count})"
    end

    ensure_bundle!
    sources = []

    # Create text source (concatenated non-URL lines)
    if text_lines.any?
      source = create_text_source(text_lines.join("\n"), "Pasted text sample")
      add_to_bundle!(source)
      sources << source
    end

    # Create URL sources
    # writing_sample is the per-user voice-content exception to per-newsroom
    # scoping. The composite (source_url, newsroom_id) unique index excludes
    # writing_samples; uniqueness is enforced by the writing_sample-only
    # partial unique on source_url alone. We set newsroom: Newsroom.default
    # by convention so the NOT NULL column constraint is satisfied — the
    # value is meaningless for writing_samples.
    default_newsroom = Newsroom.default
    urls.each do |url|
      canonical = ContentSource.canonicalize_url(url)
      existing = ContentSource.find_writing_sample_by_url(canonical)
      source = existing || ContentSource.create!(
        source_url: canonical,
        source_type: :writing_sample,
        newsroom: default_newsroom,
        title: (URI.parse(canonical) rescue nil)&.then { |u| "#{u.host}#{u.path}".truncate(80) } || canonical.truncate(80),
        crawl_status: :crawl_pending,
        garrylist_worthy: true # Admin-curated content — always worthy for RAG
      )
      add_to_bundle!(source)
      sources << source
    end

    # Enqueue analysis jobs
    sources.each { |s| AnalyzeWritingSampleJob.perform_later(s.id) }

    # Update voice status
    @voice.update!(status: "extracting") if @voice.draft?

    sources
  end

  # Ingest a zip file of text/markdown/HTML files as writing samples.
  def ingest_zip!(file)
    raise IngestError, "Zip file too large (max 10MB)" if file.size > MAX_ZIP_SIZE

    require "zip"
    existing_count = @voice.extraction_bundle&.content_bundle_items&.count.to_i
    ensure_bundle!
    sources = []

    Zip::File.open(file.path) do |zip|
      zip.each do |entry|
        next unless entry.name.match?(/\.(txt|md|html|htm)$/i)
        next if entry.directory?

        if existing_count + sources.size >= MAX_SOURCES_PER_VOICE
          Rails.logger.info "[VoiceSampleIngester] Hit #{MAX_SOURCES_PER_VOICE} source cap, skipping remaining zip entries"
          break
        end

        next if entry.size && entry.size > MAX_ENTRY_SIZE

        content = entry.get_input_stream.read(MAX_ENTRY_SIZE + 1)&.force_encoding("UTF-8")
        next if content.blank? || content.length < 50
        next if content.length > MAX_ENTRY_SIZE

        title = File.basename(entry.name, ".*").titleize
        source = create_text_source(content, title)
        add_to_bundle!(source)
        sources << source
      end
    end

    raise IngestError, "No .txt/.md/.html files found in archive" if sources.empty?

    sources.each { |s| AnalyzeWritingSampleJob.perform_later(s.id) }
    @voice.update!(status: "extracting") if @voice.draft? && sources.any?
    sources
  end

  private

  def parse_input
    urls = []
    text_lines = []

    @raw_input.to_s.lines.each do |line|
      stripped = line.strip
      next if stripped.empty?

      if url?(stripped)
        urls << stripped
      else
        text_lines << stripped
      end
    end

    [urls, text_lines]
  end

  def url?(line)
    uri = URI.parse(line)
    uri.is_a?(URI::HTTP) || uri.is_a?(URI::HTTPS)
  rescue URI::InvalidURIError
    false
  end

  def create_text_source(content, title)
    # writing_sample ContentSources are user-scoped, not newsroom-scoped (the
    # composite unique index excludes them). The newsroom_id column itself is
    # still NOT NULL though, so we anchor them to GL by convention — same as
    # voice_extraction bundles in #ensure_bundle!.
    ContentSource.create!(
      newsroom: Newsroom.default,
      source_type: :writing_sample,
      source_url: "garrylist://writing-sample/#{SecureRandom.uuid}",
      raw_content: content,
      title: title,
      crawl_status: :crawl_complete,
      word_count: content.split(/\s+/).length,
      garrylist_worthy: true # Admin-curated content — always worthy for RAG
    )
  end

  def ensure_bundle!
    return if @voice.extraction_bundle.present?

    # voice_extraction bundles aren't really newsroom-scoped (voices are
    # per-user, not per-newsroom). They live under GL by convention so the
    # NOT NULL newsroom_id constraint is satisfied. Search/RAG never reads
    # voice_extraction bundles cross-newsroom anyway.
    bundle = ContentBundle.create!(
      newsroom: Newsroom.default,
      bundle_type: :voice_extraction
    )
    @voice.update!(extraction_bundle: bundle)
  end

  def add_to_bundle!(source)
    bundle = @voice.extraction_bundle
    return if bundle.content_bundle_items.exists?(content_source: source)

    next_position = (bundle.content_bundle_items.maximum(:position) || -1) + 1
    bundle.content_bundle_items.create!(
      content_source: source,
      role: :writing_sample,
      position: next_position
    )
  end
end
