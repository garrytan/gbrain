# Discovers related content bundles that could strengthen a post's argument.
# 3-step process:
#   1. Mechanical candidate finding (source overlap + cosine similarity)
#   2. Haiku argument role evaluation (single LLM call)
#   3. Filter and format results
#
# Used by: PostResearchService (discover_related_content tool)
class RelatedBundleDiscovery
  include VerboseLogging

  ARGUMENT_ROLES = %w[supporting_evidence case_study counter_narrative authority_quote recent_development].freeze

  def initialize(bundle, excluded_bundle_ids: [])
    @bundle = bundle
    @excluded_ids = Set.new(Array(excluded_bundle_ids).map(&:to_i) << bundle.id)
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
  end

  def discover
    log "[RelatedBundleDiscovery].discover - bundle ##{@bundle.id}"

    # Step 1: Find candidates (mechanical, no LLM)
    candidates = find_candidates
    log "[RelatedBundleDiscovery].discover - #{candidates.size} candidates after dedup"
    return [] if candidates.empty?

    # Eager-load associations for Step 2 context building
    candidates = ContentBundle.where(id: candidates.map(&:id))
      .includes(:content_bundle_items, :content_sources, :post)
      .to_a

    # Step 2: Evaluate argument roles (single Haiku call)
    evaluated = evaluate_argument_roles(candidates)
    log "[RelatedBundleDiscovery].discover - #{evaluated.size} candidates evaluated"

    # Step 3: Filter (score >= threshold) and format (top N)
    min_score = config[:min_relevance_score]
    max_bundles = config[:max_bundles]

    results = evaluated
      .select { |r| r[:relevance_score] >= min_score }
      .sort_by { |r| -r[:relevance_score] }
      .first(max_bundles)

    log "[RelatedBundleDiscovery].discover - #{results.size} results above threshold (>= #{min_score})"
    results
  end

  private

  # Step 1a: Find bundles that share content sources with the current bundle.
  # Newsroom-scoped: a GL bundle never surfaces to RA's article research, even
  # when both newsrooms ingested the same root tweet (separate ContentSource +
  # ContentBundle rows per newsroom post-PR 942).
  def find_by_source_overlap
    source_ids = @bundle.content_bundle_items.pluck(:content_source_id)
    return [] if source_ids.empty?

    # Self-join: find other bundles that reference any of our sources
    ContentBundle
      .where(newsroom_id: @bundle.newsroom_id)
      .joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: source_ids })
      .where.not(id: @excluded_ids.to_a)
      .where("content_bundles.created_at > ?", config[:time_range_days].days.ago)
      .distinct
      .limit(config[:max_candidates])
      .to_a
  end

  # Step 1b: Find bundles with similar embeddings (newsroom-scoped, see above).
  def find_by_semantic_similarity
    return [] unless @bundle.embedding.present?

    threshold = config[:cosine_threshold]

    results = ContentBundle
      .with_embedding
      .where(newsroom_id: @bundle.newsroom_id)
      .where.not(id: @excluded_ids.to_a)
      .where("content_bundles.created_at > ?", config[:time_range_days].days.ago)
      .nearest_neighbors(:embedding, @bundle.embedding, distance: "cosine")
      .limit(config[:max_candidates] * 2)
      .to_a

    results.select { |b| b.neighbor_distance <= threshold }.first(config[:max_candidates])
  end

  # Deduplicate and cap candidates from both paths
  def find_candidates
    overlap = find_by_source_overlap
    log "[RelatedBundleDiscovery].find_candidates - #{overlap.size} from source overlap"

    semantic = find_by_semantic_similarity
    log "[RelatedBundleDiscovery].find_candidates - #{semantic.size} from semantic similarity"

    seen = Set.new
    combined = []
    (overlap + semantic).each do |bundle|
      next if seen.include?(bundle.id)
      next if @excluded_ids.include?(bundle.id)
      seen << bundle.id
      combined << bundle
    end

    combined.first(config[:max_candidates])
  end

  # Step 2: Single Haiku call to evaluate all candidates
  def evaluate_argument_roles(candidates)
    current_topic = @bundle.topic_summary.presence || @bundle.formatted_context_for_ai

    candidate_sections = candidates.map.with_index do |candidate, i|
      post_info = candidate.post ? " (Post: \"#{candidate.post.title}\")" : ""
      <<~SECTION
        ### Candidate #{i + 1} (bundle_id: #{candidate.id})#{post_info}

        #{candidate.formatted_context_for_ai}
      SECTION
    end

    messages = [{
      role: :user,
      content: <<~PROMPT
        You are evaluating whether related content bundles would strengthen a blog post's argument.

        ## Current Post's Source Material

        #{current_topic}

        ## Candidates

        #{candidate_sections.join("\n---\n\n")}

        ## Instructions

        For EACH candidate, evaluate:
        1. **relevance_score** (1-10): How much would this content strengthen the current post?
           - 1-3: Barely related, wouldn't add anything
           - 4-5: Same topic area but doesn't add new substance
           - 6-7: Adds useful context, a different angle, or supporting data
           - 8-10: Significantly strengthens the argument with key evidence or perspectives

        2. **argument_role**: How this content helps the post:
           - supporting_evidence: Same thesis, different data or angle
           - case_study: Same pattern, different context (another city, another policy)
           - counter_narrative: Opposing view worth addressing or rebutting
           - authority_quote: Expert or notable figure weighing in
           - recent_development: Breaking news that updates the story

        3. **how_it_helps**: One sentence explaining what this adds to the post.

        4. **best_source_ids**: Up to 3 content_source IDs from this bundle that are most useful.
           Only include IDs you can see in the candidate's content.

        Use the evaluate_candidates tool to return your assessment.
      PROMPT
    }]

    response = @llm.chat(
      messages: messages,
      tools: [evaluation_tool],
      tool_choice: { type: "tool", name: "evaluate_candidates" }
    )

    # Defensive parsing: tool_use may be nil or empty
    tool_use = response[:tool_use]&.first
    unless tool_use
      log "[RelatedBundleDiscovery].evaluate_argument_roles - no tool response from Haiku"
      return []
    end

    input = tool_use[:input]
    evaluations = input.is_a?(Hash) ? input : input.to_h
    evaluations = evaluations.with_indifferent_access

    (evaluations[:candidates] || []).map do |eval_data|
      {
        bundle_id: eval_data[:bundle_id].to_i,
        relevance_score: eval_data[:relevance_score].to_i,
        argument_role: eval_data[:argument_role].to_s,
        how_it_helps: eval_data[:how_it_helps].to_s,
        best_source_ids: Array(eval_data[:best_source_ids]).map(&:to_i)
      }
    end
  rescue => e
    log "[RelatedBundleDiscovery].evaluate_argument_roles - error: #{e.class}: #{e.message}"
    []
  end

  def evaluation_tool
    {
      name: "evaluate_candidates",
      description: "Return evaluation results for all candidate bundles",
      input_schema: {
        type: "object",
        properties: {
          candidates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                bundle_id: { type: "integer", description: "The candidate bundle ID" },
                relevance_score: { type: "integer", description: "1-10 relevance score" },
                argument_role: {
                  type: "string",
                  enum: ARGUMENT_ROLES,
                  description: "How this content helps the post"
                },
                how_it_helps: { type: "string", description: "One sentence explanation" },
                best_source_ids: {
                  type: "array",
                  items: { type: "integer" },
                  description: "Up to 3 most useful content_source IDs from this bundle"
                }
              },
              required: %w[bundle_id relevance_score argument_role how_it_helps]
            }
          }
        },
        required: ["candidates"]
      }
    }
  end

  def config
    @config ||= AppConstants.rag_discovery[:related_bundles]
  end
end
