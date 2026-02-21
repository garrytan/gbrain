# Detects entities that users discuss in chat but aren't linked to Channels.
#
# Scans unlinked UserMemory records (channel_id = nil) for categories
# that indicate entity mentions (issue, politician, group, expertise),
# then uses Opus LLM to cluster entity name variants and enrich with stats.
#
# Returns gaps sorted by mention_count DESC.
#
class KnowledgeGapService
  include VerboseLogging
  include LlmResponseParser

  RELEVANT_CATEGORIES = %w[issue politician group expertise].freeze
  MEMORY_LIMIT = 200
  MIN_MEMORIES_THRESHOLD = 3

  SYSTEM_PROMPT = <<~SYSTEM.freeze
    You are analyzing user memories from a civic engagement platform to find entities
    (politicians, issues, organizations, topics) that users care about but the platform
    doesn't have structured data for yet.

    Given a list of user memories, cluster them by the entity they reference.
    Multiple memories may reference the same entity with different name variants
    (e.g., "Scott Wiener", "Wiener", "Senator Wiener" are all the same person).

    Return a JSON array of entity clusters, each with:
    - "entity_name": the canonical name for this entity
    - "entity_type": one of "politician", "issue", "organization", "policy", "election"
    - "memory_ids": array of memory IDs that reference this entity
    - "summary": one sentence describing what users say about this entity

    Guidelines:
    - Only cluster memories that clearly reference the same entity
    - If a memory is too vague to attribute to a specific entity, skip it
    - Prefer the most formal/complete name as the canonical name
    - Sort by number of memories DESC (most mentioned first)
    - Maximum 20 clusters
  SYSTEM

  def initialize(since: 30.days.ago)
    @since = since
  end

  def detect
    memories = fetch_unlinked_memories
    log "[KnowledgeGapService].detect - found #{memories.size} unlinked memories"

    return [] if memories.size < MIN_MEMORIES_THRESHOLD

    clusters = call_llm(memories)
    log "[KnowledgeGapService].detect - LLM returned #{clusters.size} clusters"

    enrich_clusters(clusters, memories)
  end

  private

  def fetch_unlinked_memories
    UserMemory
      .active
      .where(channel_id: nil)
      .where(category: RELEVANT_CATEGORIES)
      .where("user_memories.created_at > ?", @since)
      .order(created_at: :desc)
      .limit(MEMORY_LIMIT)
  end

  def call_llm(memories)
    memory_text = memories.map do |m|
      "ID:#{m.id} | category:#{m.category} | #{m.content}"
    end.join("\n")

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS)
    response = adapter.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: "User memories to analyze:\n\n#{memory_text}" }]
    )

    text = strip_markdown_code_block(response[:content] || "")
    match = text.match(/\[.*\]/m)
    unless match
      log "[KnowledgeGapService].call_llm - no JSON array found"
      return []
    end

    JSON.parse(match[0])
  rescue JSON::ParserError => e
    log "[KnowledgeGapService].call_llm - JSON parse error: #{e.message}"
    []
  end

  def enrich_clusters(clusters, memories)
    memory_map = memories.index_by(&:id)

    clusters.filter_map do |cluster|
      memory_ids = Array(cluster["memory_ids"]).map(&:to_i)
      matched_memories = memory_ids.filter_map { |id| memory_map[id] }
      next if matched_memories.empty?

      {
        entity_name: cluster["entity_name"],
        entity_type: cluster["entity_type"],
        mention_count: matched_memories.size,
        user_count: matched_memories.map(&:user_id).uniq.size,
        sample_contexts: matched_memories.first(3).map(&:content),
        summary: cluster["summary"],
        memory_ids: matched_memories.map(&:id)
      }
    end.sort_by { |g| -g[:mention_count] }
  end
end
