class ChatMessage < ApplicationRecord
  belongs_to :chat_conversation, touch: true, counter_cache: :message_count

  ROLES = %w[user assistant system].freeze

  validates :role, presence: true, inclusion: { in: ROLES }
  validates :content, presence: true

  scope :by_created, -> { order(created_at: :asc) }
  scope :user_messages, -> { where(role: "user") }
  scope :assistant_messages, -> { where(role: "assistant") }

  def user?
    role == "user"
  end

  def assistant?
    role == "assistant"
  end

  def to_api_format
    { role: role, content: content }
  end

  # Get cited ContentSource records, preserving the order they were cited
  def cited_sources
    return ContentSource.none if cited_source_ids.blank?
    # Preserve order by fetching and sorting by the original array order
    sources = ContentSource.where(id: cited_source_ids).index_by(&:id)
    cited_source_ids.map { |id| sources[id] }.compact
  end

  def has_citations?
    cited_source_ids.present? && cited_source_ids.any?
  end

  # ──────────────────────────────────────────────────────────
  # Analytics class methods for /admin/chats dashboard
  #
  # Data flow:
  #   tool_calls_since(90d) → raw tool_call hashes
  #       ├─→ knowledge_gap_summary() → [{query, count, found_results, last_asked}]
  #       └─→ topic_summary()         → [{display_name, channel_type, count}]
  # ──────────────────────────────────────────────────────────

  # Pluck only tool_calls JSONB arrays for efficiency (not full metadata)
  # Returns flat array of individual tool_call hashes
  def self.tool_calls_since(since, limit: 5000)
    where(role: "assistant")
      .where("metadata->'tool_calls' IS NOT NULL")
      .where("created_at >= ?", since)
      .order(created_at: :desc)
      .limit(limit)
      .pluck(Arel.sql("metadata->'tool_calls'"), :created_at)
      .flat_map { |tc_json, created_at|
        Array(tc_json).map { |tc| tc.is_a?(Hash) ? tc.merge("_created_at" => created_at) : nil }.compact
      }
  end

  # Aggregate search_knowledge queries: which searches returned results vs empty
  # Returns array sorted by frequency desc:
  #   [{query: "housing policy", count: 5, found_results: true, last_asked: Time}, ...]
  def self.knowledge_gap_summary(tool_calls_data)
    search_calls = tool_calls_data.select { |tc| tc.dig("name") == "search_knowledge" }
    return [] if search_calls.empty?

    grouped = Hash.new { |h, k| h[k] = { count: 0, found_results: false, last_asked: nil } }

    search_calls.each do |tc|
      query = tc.dig("input", "query").to_s.strip.downcase
      next if query.blank?

      entry = grouped[query]
      entry[:count] += 1
      # Heuristic: result_length > 100 means results were found
      # ("No relevant content found..." is ~65 chars)
      entry[:found_results] ||= tc.dig("result_length").to_i > 100
      created_at = tc["_created_at"]
      entry[:last_asked] = created_at if created_at && (entry[:last_asked].nil? || created_at > entry[:last_asked])
    end

    grouped.map { |query, data| { query: query, **data } }
      .sort_by { |g| -g[:count] }
  end

  # Match search queries against Channel keywords to build topic heatmap
  # Returns array sorted by activity count desc:
  #   [{display_name: "Housing & YIMBY", channel_type: "issue", count: 12}, ...]
  def self.topic_summary(tool_calls_data, channels)
    search_calls = tool_calls_data.select { |tc| tc.dig("name") == "search_knowledge" }
    return [] if search_calls.empty?

    # Build keyword → channel lookup from preloaded channels
    keyword_map = {}
    channels.each do |ch|
      next if ch.name == "ignored"
      Array(ch.keywords).each { |kw| keyword_map[kw.to_s.downcase] = ch }
      keyword_map[ch.name.downcase] = ch
      keyword_map[ch.display_name.downcase] = ch if ch.display_name.present?
    end

    channel_counts = Hash.new(0)
    unmatched_count = 0

    search_calls.each do |tc|
      query = tc.dig("input", "query").to_s.strip.downcase
      next if query.blank?

      # Check explicit channel filter first
      explicit_channel = tc.dig("input", "channel").to_s.strip.downcase
      if explicit_channel.present? && keyword_map[explicit_channel]
        channel_counts[keyword_map[explicit_channel]] += 1
        next
      end

      # Keyword match: find first channel whose keyword appears in the query
      matched = keyword_map.find { |kw, _| query.include?(kw) && kw.length >= 3 }
      if matched
        channel_counts[matched[1]] += 1
      else
        unmatched_count += 1
      end
    end

    results = channel_counts.map { |ch, count|
      { display_name: ch.display_name, channel_type: ch.channel_type, count: count }
    }.sort_by { |t| -t[:count] }

    # Add unmatched bucket at the end
    if unmatched_count > 0
      results << { display_name: "Unmatched queries", channel_type: nil, count: unmatched_count }
    end

    results
  end
end
