# Parses note-tweet.js from a Twitter archive for long-form Twitter Notes
# Note-tweets have no engagement metrics, so we import all since June 2021
class NoteTweetImportService
  CUTOFF_DATE = Date.new(2021, 6, 1)

  attr_reader :archive_path

  def initialize(archive_path)
    @archive_path = archive_path
  end

  # Parse and filter note-tweets from the archive
  # Returns array of note-tweet hashes meeting date criteria
  def parse_and_filter
    notes = parse_archive

    notes.select do |note|
      created_at = note["createdAt"]
      next false if created_at.blank?

      published_at = Time.parse(created_at)
      published_at >= CUTOFF_DATE
    end
  end

  # Convert note-tweet format to tweets.js-like format for unified processing
  def normalize_to_tweet_format(note)
    {
      "id_str" => note["noteTweetId"],
      "full_text" => note.dig("core", "text"),
      "created_at" => note["createdAt"],  # Already ISO8601
      "favorite_count" => 0,  # Not available in archive
      "retweet_count" => 0,   # Not available in archive
      "in_reply_to_status_id" => nil,
      "in_reply_to_user_id_str" => nil,
      "entities" => {
        "urls" => (note.dig("core", "urls") || []).map do |url|
          {
            "url" => url["shortUrl"],
            "expanded_url" => url["expandedUrl"],
            "display_url" => url["displayUrl"]
          }
        end
      },
      "_source" => "note_tweet"  # Flag for tracking
    }
  end

  # Parse the archive file and return all note-tweets
  def parse_archive
    raise "Archive file not found: #{archive_path}" unless File.exist?(archive_path)

    content = File.read(archive_path)
    # Note-tweets have a JS prefix like "window.YTD.note_tweet.part0 = "
    json_content = content.sub(/^window\.YTD\.note_tweet\.part\d+\s*=\s*/, "")
    JSON.parse(json_content).map { |item| item["noteTweet"] }.compact
  end

  # Get stats about the archive without importing
  def stats
    notes = parse_archive
    filtered = parse_and_filter
    normalized = filtered.map { |n| normalize_to_tweet_format(n) }

    urls = normalized.flat_map { |t| extract_external_urls(t) }

    {
      total_in_archive: notes.count,
      qualifying_notes: filtered.count,
      external_urls: urls.uniq.count,
      date_range: date_range(filtered)
    }
  end

  private

  def date_range(notes)
    dates = notes.filter_map { |n| Time.parse(n["createdAt"]) rescue nil }
    return nil if dates.empty?

    {
      earliest: dates.min,
      latest: dates.max
    }
  end

  def extract_external_urls(tweet)
    (tweet.dig("entities", "urls") || []).filter_map do |url_entity|
      expanded_url = url_entity["expanded_url"]
      next if expanded_url.blank?
      next if expanded_url.match?(/x\.com|twitter\.com|t\.co/)
      expanded_url
    end
  end
end
