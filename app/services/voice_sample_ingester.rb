# frozen_string_literal: true

# Parses a unified textarea containing text samples and URLs,
# creates ContentSource records, and enqueues analysis jobs.
#
# Usage:
#   VoiceSampleIngester.new(voice, "Here's my writing...\nhttps://example.com/article").ingest!
class VoiceSampleIngester
  class IngestError < StandardError; end

  MAX_SOURCES_PER_VOICE = 20

  def initialize(voice, raw_input)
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
      text_content = text_lines.join("\n")
      source = ContentSource.create!(
        source_type: :writing_sample,
        source_url: "garrylist://writing-sample/#{SecureRandom.uuid}",
        raw_content: text_content,
        title: "Pasted text sample",
        crawl_status: :crawl_complete,
        word_count: text_content.split(/\s+/).length
      )
      add_to_bundle!(source)
      sources << source
    end

    # Create URL sources
    urls.each do |url|
      canonical = ContentSource.canonicalize_url(url)
      source = ContentSource.find_or_create_by!(source_url: canonical) do |s|
        s.source_type = :writing_sample
        uri = URI.parse(canonical) rescue nil
        slug = uri ? "#{uri.host}#{uri.path}".truncate(80) : canonical.truncate(80)
        s.title = slug
        s.crawl_status = :crawl_pending
      end
      add_to_bundle!(source)
      sources << source
    end

    # Enqueue analysis jobs
    sources.each { |s| AnalyzeWritingSampleJob.perform_later(s.id) }

    # Update voice status
    @voice.update!(status: "extracting") if @voice.draft?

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

  def ensure_bundle!
    return if @voice.extraction_bundle.present?

    bundle = ContentBundle.create!(bundle_type: :voice_extraction)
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
