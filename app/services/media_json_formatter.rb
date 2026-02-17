# frozen_string_literal: true

# Unified media JSON building for post generation prompts
# Used by: PostResearchService, PostPromptBuilder
#
# Provides consistent JSON structure for media across both phases,
# with all fields needed for featured image selection and inline embeds.
class MediaJsonFormatter
  def initialize(media)
    @media = media
    @source = media.content_source
    @metadata = media.metadata || {}
  end

  # Build comprehensive JSON for a single media item
  def build
    data = base_fields
    data.merge!(source_context)
    data.merge!(content_fields)
    data.merge!(pdf_fields) if @media.pdf_chart?
    data.compact
  end

  # Class method for convenience
  def self.build(media)
    new(media).build
  end

  # Format a collection of media items
  def self.build_catalog(media_collection)
    return "[]" if media_collection.empty?

    media_data = media_collection.map { |m| build(m) }
    JSON.pretty_generate(media_data)
  end

  private

  def base_fields
    {
      id: @media.id,
      type: media_type_label,
      size: media_size_label
    }
  end

  def media_type_label
    case @media.media_type
    when "video", "animated_gif", "youtube" then "video"
    when "pdf_chart" then "chart"
    else "photo"
    end
  end

  def media_size_label
    return "-" if @media.video?

    width = @metadata["width"]
    height = @metadata["height"]

    begin
      if @media.file&.attached? && @media.file.analyzed?
        width ||= @media.file.metadata[:width]
        height ||= @media.file.metadata[:height]
      end
    rescue StandardError
      # S3 not configured
    end

    return "-" unless width && height

    if width >= 1200 || height >= 800
      "LARGE"
    elsif width >= 600 || height >= 400
      "medium"
    else
      "small"
    end
  end

  def source_context
    if @source.source_type == "tweet"
      tweet_source_context
    elsif @source.source_type == "pdf_document"
      pdf_source_context
    else
      article_source_context
    end
  end

  def tweet_source_context
    username = @source.metadata&.dig("author_username") || "unknown"
    author_name = @source.metadata&.dig("author_name")
    tweet_text = @source.raw_content.to_s

    data = {
      source_type: "tweet",
      tweet_author: username,
      tweet_text: tweet_text
    }
    data[:author_name] = author_name if author_name

    # Extract speaker/subject from tweet if it mentions someone by name
    speaker = extract_speaker_from_tweet(tweet_text)
    data[:speaker_subject] = speaker if speaker

    data
  end

  def pdf_source_context
    {
      source_type: "pdf",
      pdf_title: @source.title || @source.source_url,
      pdf_url: @source.source_url,
      page: @metadata["page"],
      chart_type: @metadata["chart_type"]
    }.compact
  end

  def article_source_context
    data = {
      source_type: "article",
      article_title: @source.title || @source.source_url
    }

    # LLM-extracted context for article body images
    data[:subject] = @metadata["subject"] if @metadata["subject"].present?
    data[:suggested_caption] = @metadata["caption"] if @metadata["caption"].present?
    data[:article_context] = @metadata["context"] if @metadata["context"].present?
    data[:photo_credit] = @metadata["photo_credit"] if @metadata["photo_credit"].present?

    data
  end

  def content_fields
    data = {}

    # Visual description for photos and charts
    if (@media.photo? || @media.pdf_chart?) && @media.visual_description.present?
      data[:visual_description] = @media.visual_description
    end

    # Transcript for videos
    if @media.video? && @media.extracted_text.present?
      data[:transcript] = @media.extracted_text
    end

    # OCR/extracted text for images and charts
    if (@media.photo? || @media.pdf_chart?) && @media.extracted_text.present?
      data[:ocr_text] = @media.extracted_text
    end

    data
  end

  def pdf_fields
    return {} unless @media.pdf_chart? && @media.attached_file.attached?

    # Use public_url which prefers CloudFront (S3 bucket is private)
    { url: @media.public_url }
  end

  # Extract speaker/subject identification from tweet text
  # Looks for patterns like "Regent Sures:", "Prof. Betts responding", "CEO Smith says"
  def extract_speaker_from_tweet(text)
    return nil if text.blank?

    # Pattern: Name at start followed by colon (e.g., "Regent Sures: ...")
    if text =~ /^((?:Regent|Prof\.|Professor|Dr\.|CEO|Mayor|Senator|Rep\.|Governor|Chair|Director|President)\s+[\w\s]+?):/i
      return $1.strip
    end

    # Pattern: Name mentioned as subject (e.g., "Regent Sures on the SAT decision")
    if text =~ /^((?:Regent|Prof\.|Professor|Dr\.|CEO|Mayor|Senator|Rep\.|Governor|Chair|Director|President)\s+[\w]+)/i
      return $1.strip
    end

    # Pattern: Name followed by action verb (e.g., "Janet Napolitano says", "John Smith responds")
    if text =~ /^([\w\s]+?)\s+(?:says|responds|explains|argues|claims|states|asks|grills|challenges|admits)/i
      candidate = $1.strip
      # Only return if it looks like a name (has capital letters, not too long)
      return candidate if candidate.length < 40 && candidate =~ /[A-Z]/
    end

    nil
  end
end
