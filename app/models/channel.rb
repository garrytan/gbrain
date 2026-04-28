class Channel < ApplicationRecord
  # == Data Documentation ==
  # Classification tag for content. Types: issue, race, proposition, politician, region, system. ignored = non-political.
  #
  # == Key Columns ==
  # channel_type: string.
  # description: text (nullable).
  # display_name: string.
  # embedding: vector (nullable).
  # is_active: boolean (nullable).
  # keywords: jsonb (nullable).
  # metadata: jsonb (nullable).
  # name: string.
  # position: integer (nullable).
  # summary: text (nullable).
  # summary_generation_status: string (nullable).
  # summary_generation_started_at: datetime (nullable).

  # Base key for the channels-index page cache. The actual key is
  # outlet-scoped via Outlets::PageCache (read: `read_key(:channels_index)`,
  # invalidate: `invalidate_listings(:channels_index)`).
  INDEX_CACHE_KEY = "channels_index_body".freeze

  belongs_to :newsroom, optional: true

  has_many :post_classifications, dependent: :destroy
  has_many :posts, through: :post_classifications
  has_many :meeting_agenda_items, dependent: :nullify
  has_many :user_channel_preferences, dependent: :destroy
  has_many :x_posts
  has_neighbors :embedding

  CHANNEL_TYPES = %w[issue race proposition politician region system].freeze

  validates :channel_type, presence: true, inclusion: { in: CHANNEL_TYPES }
  validates :name, presence: true, uniqueness: true
  validates :display_name, presence: true

  scope :active, -> { where(is_active: true) }
  scope :ordered, -> { order(position: :asc, display_name: :asc) }
  scope :issues, -> { where(channel_type: "issue") }
  scope :races, -> { where(channel_type: "race") }
  scope :propositions, -> { where(channel_type: "proposition") }
  scope :politicians, -> { where(channel_type: "politician") }
  scope :regions, -> { where(channel_type: "region") }
  scope :real, -> { where.not(channel_type: "system") }

  # Public-facing query scope. See Post#for_outlet for the full pattern.
  # Channel.belongs_to :newsroom is optional, so this hides global/system
  # channels — public channel taxonomy is owned by a specific newsroom.
  scope :for_outlet, ->(outlet = Current.outlet) {
    raise ArgumentError, "for_outlet requires an outlet (Current.outlet is nil)" unless outlet
    where(newsroom: (outlet == Current.outlet && Current.newsroom) || outlet.newsroom)
  }

  # Top N published posts per channel, newest first.
  # Uses a SQL window function to avoid loading all posts into Ruby.
  # Returns { channel_id => [post, post, ...] }
  def self.recent_posts_by_channel(channel_ids, limit: 4)
    return {} if channel_ids.empty?

    post_ids = connection.select_values(<<~SQL.squish)
      SELECT ranked.id FROM (
        SELECT posts.id, post_classifications.channel_id,
               ROW_NUMBER() OVER (
                 PARTITION BY post_classifications.channel_id
                 ORDER BY COALESCE(posts.display_date, posts.created_at) DESC
               ) AS rn
        FROM posts
        INNER JOIN post_classifications ON post_classifications.post_id = posts.id
        WHERE posts.status = 'published'
          AND post_classifications.channel_id IN (#{channel_ids.map(&:to_i).join(',')})
      ) ranked WHERE ranked.rn <= #{limit.to_i}
    SQL

    return {} if post_ids.empty?

    Post.where(id: post_ids)
      .joins(:post_classifications)
      .where(post_classifications: { channel_id: channel_ids })
      .includes(:featured_content_media)
      .select("posts.*, post_classifications.channel_id AS _channel_id")
      .group_by { |p| p._channel_id }
  end

  # The "ignored" channel is a system channel for non-political content.
  # Content classified as "ignored" is NOT ingested.
  def self.ignored
    find_by(name: "ignored")
  end

  def self.find_or_create_ignored!
    find_or_create_by!(name: "ignored") do |ch|
      ch.channel_type = "system"
      ch.display_name = "Ignored"
      ch.description = "Non-political content that doesn't fit any real channel"
      ch.is_active = false
      ch.position = 9999
    end
  end

  # Find a channel matching a user's issue/politician mention
  # Uses fuzzy matching on name, display_name, and keywords
  # Find a channel matching a query string. Accepts optional pre-computed
  # embedding to avoid redundant API calls when the caller has already
  # batch-embedded queries (e.g., ContentDiscoveryService).
  # newsroom: scopes the lookup to channels owned by that newsroom (channels
  # are per-newsroom — `belongs_to :newsroom, optional: true`). When nil the
  # lookup is global; pass it from per-newsroom callers (chat tools, content
  # relevance) so RA queries don't match GL channels and vice versa.
  def self.find_for_issue(query, embedding: nil, newsroom: nil)
    return nil if query.blank?

    normalized = query.downcase.strip
    base = newsroom ? where(newsroom_id: newsroom.id) : all

    # Try exact match on name first
    exact = base.find_by("LOWER(name) = ?", normalized)
    return exact if exact

    # Try display_name match
    display = base.find_by("LOWER(display_name) = ?", normalized)
    return display if display

    # Try partial match on name or display_name
    sanitized = sanitize_sql_like(normalized)
    partial = base.where("LOWER(name) LIKE ? OR LOWER(display_name) LIKE ?", "%#{sanitized}%", "%#{sanitized}%").first
    return partial if partial

    # Try keyword matching (keywords is a jsonb array)
    if column_names.include?("keywords")
      # Use jsonb containment operator for array of strings
      keyword_match = base.where("keywords @> ?", [normalized].to_json).first
      return keyword_match if keyword_match
    end

    # Semantic search using embeddings if available
    # Skip in test environment to avoid API calls
    if column_names.include?("embedding") && !Rails.env.test?
      begin
        query_embedding = embedding || EmbeddingService.embed(query)
        if query_embedding
          embedding_scope = newsroom ? active.where(newsroom_id: newsroom.id) : active
          nearest = embedding_scope.nearest_neighbors(:embedding, query_embedding, distance: "cosine").limit(1).first
          return nearest if nearest
        end
      rescue StandardError => e
        Rails.logger.warn("[Channel.find_for_issue] Embedding search failed: #{e.message}")
      end
    end

    nil
  end

  def issue?
    channel_type == "issue"
  end

  def race?
    channel_type == "race"
  end

  def proposition?
    channel_type == "proposition"
  end

  def politician?
    channel_type == "politician"
  end

  def region?
    channel_type == "region"
  end

  def system?
    channel_type == "system"
  end

  def ignored?
    name == "ignored"
  end

  # Build an Exa search query tailored to this channel's type and keywords.
  # Used by NewsScanService to search for relevant news articles.
  #
  # Query templates by channel_type:
  #   issue:       "{display_name}" {keywords} California
  #   region:      "{display_name}" local politics news
  #   politician:  "{display_name}" {keywords}
  #   proposition: "{display_name}" {keywords} California
  #   default:     "{display_name}" {keywords}
  def exa_search_query
    kw = keywords_for_search
    case channel_type
    when "issue"       then %("#{display_name}" #{kw} California)
    when "region"      then %("#{display_name}" local politics news)
    when "politician"  then %("#{display_name}" #{kw})
    when "proposition" then %("#{display_name}" #{kw} California)
    else                    %("#{display_name}" #{kw})
    end.squish
  end

  # Join first 5 keywords into a space-separated string for search queries
  def keywords_for_search
    return "" if keywords.blank?
    Array(keywords).first(5).join(" ")
  end
end
