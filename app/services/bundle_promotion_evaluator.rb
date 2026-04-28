class BundlePromotionEvaluator
  MAX_CANDIDATES = 5
  COSINE_DISTANCE_THRESHOLD = 0.4

  def initialize(worthy_bundle)
    @worthy_bundle = worthy_bundle
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
  end

  # Find rejected bundles near this worthy bundle and re-evaluate them.
  # Returns array of promoted bundles.
  def evaluate!
    return [] unless @worthy_bundle.embedding.present?

    candidates = find_candidates
    return [] if candidates.empty?

    promoted = []
    candidates.each do |candidate|
      next if candidate.promoted_at.present?

      result = evaluate_candidate(candidate)
      if result[:promote]
        candidate.update!(
          post_worthy: true,
          post_worthy_reasoning: "Promoted: #{result[:reasoning]}",
          worthiness_evaluated_at: Time.current,
          promoted_at: Time.current,
          promoted_by: @worthy_bundle
        )
        promoted << candidate
      end
    end

    promoted
  end

  # Generate a topic summary and embedding for a bundle.
  # Used by ProcessJob step 4.5 and the backfill rake task.
  def self.generate_embedding!(bundle)
    return if bundle.embedding.present?

    summary = generate_topic_summary(bundle)
    bundle.update!(topic_summary: summary)

    embedding = EmbeddingService.embed(summary)
    bundle.update!(embedding: embedding)
  end

  def self.generate_topic_summary(bundle)
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      messages: [{ role: :user, content: topic_summary_prompt(bundle) }]
    )
    response[:content].to_s.strip
  end

  private

  # Newsroom-scoped: a worthy GL bundle must not promote a near-duplicate RA
  # bundle (or vice versa). Each newsroom evaluates its own corpus.
  def find_candidates
    # Fetch more than needed, then filter by distance in Ruby
    # (neighbor_distance is a virtual attribute, not a SQL column)
    results = ContentBundle
      .where(newsroom_id: @worthy_bundle.newsroom_id)
      .not_worthy
      .not_promoted
      .with_embedding
      .nearest_neighbors(:embedding, @worthy_bundle.embedding, distance: "cosine")
      .limit(MAX_CANDIDATES * 2)
      .to_a

    results.select { |b| b.neighbor_distance <= COSINE_DISTANCE_THRESHOLD }.first(MAX_CANDIDATES)
  end

  def evaluate_candidate(candidate)
    response = @llm.chat(
      messages: [{ role: :user, content: promotion_prompt(candidate) }],
      tools: [promotion_tool],
      tool_choice: { type: "tool", name: "evaluate_promotion" }
    )

    tool_use = response[:tool_use]&.first
    return { promote: false, reasoning: "No tool response" } unless tool_use

    input = tool_use[:input]
    result = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
    { promote: result[:promote], reasoning: result[:reasoning] }
  end

  def promotion_tool
    {
      name: "evaluate_promotion",
      description: "Evaluate if a rejected content bundle should be promoted to generate its own post",
      input_schema: {
        type: "object",
        properties: {
          promote: { type: "boolean", description: "true if the bundle should be promoted" },
          reasoning: { type: "string", description: "Brief explanation" }
        },
        required: ["promote", "reasoning"]
      }
    }
  end

  def promotion_prompt(candidate)
    <<~PROMPT
      A content bundle was previously rejected as not worthy of its own blog post.
      Now a related worthy bundle has generated a post. Should this rejected bundle
      be promoted to generate its own companion post?

      ## Worthy Bundle (already generating a post)

      #{@worthy_bundle.formatted_context_for_ai}

      ## Candidate Bundle (previously rejected)

      #{candidate.formatted_context_for_ai}

      ## Criteria

      Promote (promote: true) if:
      - The candidate adds meaningful context, a different angle, or supporting evidence for the same topic
      - It would make a good standalone companion post that complements the worthy bundle's post
      - It has enough substance to generate a full blog post on its own

      Do NOT promote (promote: false) if:
      - The candidate is only tangentially related
      - It's too thin or trivial to sustain its own post
      - It essentially duplicates what the worthy bundle already covers

      Use the evaluate_promotion tool to return your assessment.
    PROMPT
  end

  def self.topic_summary_prompt(bundle)
    <<~PROMPT
      Summarize the topic of this content in one sentence. Be specific and concrete.
      Focus on the key subject matter, not meta-commentary about the content format.

      #{bundle.formatted_context_for_ai}

      Respond with just the one-sentence summary, nothing else.
    PROMPT
  end
end
