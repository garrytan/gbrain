class ChatMessage < ApplicationRecord
  # == Data Documentation ==
  # Individual message in a chat conversation. Role: user, assistant, system, tool_call, tool_result.
  #
  # == Key Columns ==
  # chat_conversation_id: integer.
  # cited_source_ids: jsonb (nullable).
  # content: text (nullable).
  # metadata: jsonb (nullable).
  # role: string (nullable).
  # channel_id: integer (nullable).
  # classified_at: datetime (nullable).

  belongs_to :chat_conversation, touch: true, counter_cache: :message_count
  belongs_to :channel, optional: true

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

  # Get cited ContentSource records, preserving the order they were cited.
  # Honors preload_cited_sources! (sets @cached_cited_sources) to avoid N+1
  # when rendering a list of messages.
  def cited_sources
    return @cached_cited_sources if defined?(@cached_cited_sources)
    return ContentSource.none if cited_source_ids.blank?
    sources = ContentSource.where(id: cited_source_ids).index_by(&:id)
    cited_source_ids.map { |id| sources[id] }.compact
  end

  def has_citations?
    cited_source_ids.present? && cited_source_ids.any?
  end

  # Preloads cited_sources across a batch of messages with ONE query.
  # Call before iterating to render messages in a chat panel.
  def self.preload_cited_sources!(messages)
    all_ids = messages.flat_map { |m| Array(m.cited_source_ids) }.uniq.compact
    return if all_ids.empty?
    sources = ContentSource.where(id: all_ids).index_by(&:id)
    messages.each do |m|
      ordered = Array(m.cited_source_ids).filter_map { |id| sources[id] }
      m.instance_variable_set(:@cached_cited_sources, ordered)
    end
  end

  # ──────────────────────────────────────────────────────────
  # Analytics class methods for /admin/chats dashboard
  #
  # Data flow:
  #   tool_calls_since(90d) → raw tool_call hashes
  #       └─→ knowledge_gap_summary()        → [{query, count, found_results, last_asked}]
  #
  #   classified_topic_summary(channels)     → [{display_name, channel_type, count}]
  #       (queries channel_id FK set by ChatMessageClassifierService)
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

  # LLM-classified topic distribution from channel_id FK on user messages.
  # Returns array sorted by count desc:
  #   [{display_name: "Housing & YIMBY", channel_type: "issue", count: 12}, ...]
  # Includes "Other" row for messages classified but with no channel (unclear).
  def self.classified_topic_summary(channels, since: 90.days.ago)
    classified = where(role: "user")
      .where.not(classified_at: nil)
      .where("created_at >= ?", since)

    # Count by channel_id (NULL = classified but unclear)
    raw_counts = classified.group(:channel_id).count

    # Build channel lookup
    channel_map = channels.index_by(&:id)

    results = []
    other_count = 0

    raw_counts.each do |channel_id, count|
      if channel_id.nil?
        other_count += count
        next
      end

      ch = channel_map[channel_id]
      next unless ch && !ch.ignored?

      results << {
        display_name: ch.display_name,
        channel_type: ch.channel_type,
        count: count
      }
    end

    results.sort_by! { |t| -t[:count] }

    if other_count > 0
      results << { display_name: "Other", channel_type: nil, count: other_count }
    end

    results
  end
end
