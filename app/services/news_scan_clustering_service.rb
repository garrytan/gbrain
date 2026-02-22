# Clusters articles from a news scan into scored story pitches for a single channel.
# Called by NewsScanService for each channel that has 3+ new articles.
#
# Uses Sonnet tool_use to produce a briefing with:
#   - headline, angle, why_interesting
#   - worthiness_score (0-100)
#   - editorial_brief (LLM's editorial suggestion — admin reads, not auto-injected)
#   - evidence_preview [{title, url, date, key_quote}]
#   - article_ids
#
# Inlines the LLM calling pattern from StoryClusteringService:
#   LlmClient → single user message → tool_choice forced → parse tool_use response
#   Not extracted to a concern because the tool schemas and response processing
#   are completely different between the two services (~22 lines shared vs ~190 unique).
#
# Pipeline position:
#   NewsScanJob → NewsScanService → [this service] → NewsScanCluster records
#
class NewsScanClusteringService
  include VerboseLogging

  def initialize(verbose: false)
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    @verbose = verbose
    self.verbose_logging = verbose
  end

  # Cluster articles for a single channel into story pitches.
  # Returns array of NewsScanCluster records (persisted).
  def cluster!(news_scan:, channel:, articles:)
    log "[NewsScanClusteringService].cluster! - channel=#{channel.display_name}, articles=#{articles.length}"

    prompt = build_prompt(channel, articles)
    clusters_data = call_llm(prompt)

    unless clusters_data
      log "[NewsScanClusteringService].cluster! - no clusters returned from LLM"
      return []
    end

    persist_clusters(news_scan, channel, clusters_data, articles)
  end

  private

  # ─────────────────────────────────────────────────────────
  # LLM calling pattern (inlined from StoryClusteringService):
  #   1. Build single user message with channel context
  #   2. Force tool_choice to produce_briefing
  #   3. Parse tool_use response, extract clusters array
  #   4. Handle both string and symbol keys (API inconsistency)
  # ─────────────────────────────────────────────────────────
  def call_llm(prompt)
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [briefing_tool],
      tool_choice: { type: "tool", name: "produce_briefing" },
      max_tokens: 8192
    )

    tool_use = response[:tool_use]&.first
    unless tool_use
      log "[NewsScanClusteringService].call_llm - no tool response"
      return nil
    end

    input = tool_use[:input]
    clusters = input.is_a?(Hash) ? input["clusters"] || input[:clusters] : nil

    unless clusters.is_a?(Array)
      log "[NewsScanClusteringService].call_llm - invalid response format"
      return nil
    end

    log "[NewsScanClusteringService].call_llm - LLM returned #{clusters.length} clusters"
    clusters
  end

  def persist_clusters(news_scan, channel, clusters_data, articles)
    article_id_set = articles.map(&:id).to_set

    clusters_data.filter_map do |data|
      data = data.is_a?(Hash) ? data.with_indifferent_access : data.to_h.with_indifferent_access

      headline = data[:headline].to_s.strip
      next if headline.blank?

      # Only include article_ids that belong to this scan's articles
      cluster_article_ids = Array(data[:article_ids]).map(&:to_i).select { |id| article_id_set.include?(id) }
      score = data[:worthiness_score].to_i.clamp(0, 100)

      cluster = news_scan.news_scan_clusters.create!(
        channel: channel,
        headline: headline,
        angle: data[:angle].to_s.strip.presence,
        why_interesting: data[:why_interesting].to_s.strip.presence,
        worthiness_score: score,
        article_ids: cluster_article_ids,
        evidence_preview: Array(data[:evidence_preview]),
        editorial_brief: data[:editorial_brief].to_s.strip.presence,
        dismissed: score < 40
      )

      indent do
        color = cluster.score_color
        log "[NewsScanClusteringService].persist - #{score} [#{color}] #{headline} (#{cluster_article_ids.length} articles)#{' [dismissed]' if cluster.dismissed?}"
      end

      cluster
    end
  end

  def build_prompt(channel, articles)
    <<~PROMPT
      You are an editorial intelligence analyst for Garry's List, a civic
      engagement platform. Your job is to identify newsworthy story angles
      from raw search results and produce actionable editorial briefs.

      #{worthiness_criteria}

      #{abbreviated_voice}

      ## Channel

      NAME: #{channel.display_name} (#{channel.channel_type})
      DESCRIPTION: #{channel.description}

      #{channel_context(channel)}

      ## New Articles from Today's Scan

      #{format_articles(articles)}

      ## Instructions

      Cluster these articles into story angles. For each cluster:
      1. Score worthiness 0-100 based on the criteria above
      2. Write "why_interesting" — 1-2 sentences an admin sees on the card (be specific, name names)
      3. Write "editorial_brief" — your suggested editorial direction:
         - What the story is about (factual core)
         - The angle/framing that makes it Garry's List material
         - Which sources to emphasize and why
         - What to dig deeper on during research
      4. Extract evidence_preview with key quotes for quick admin scanning
      5. Include article_ids for articles that belong to this cluster

      Articles can appear in multiple clusters if genuinely relevant.
      Score ruthlessly — only truly newsworthy angles deserve 80+.
      A score below 40 means "not worth admin time" and will be auto-dismissed.

      Use the produce_briefing tool to return your clusters.
    PROMPT
  end

  def worthiness_criteria
    <<~CRITERIA
      ## Worthiness Criteria

      INCLUDE (high score):
      - Politics at any level (local, state, national, international)
      - Policy discussions (taxes, housing, crime, regulation, trade, etc.)
      - Capitalism, economics, markets
      - Techno-optimism, technological progress, innovation, scientific breakthroughs
      - Abundance mindset, civilizational progress
      - AI progress, energy abundance, space exploration, nuclear power
      - Civic engagement, calls to action
      - Media criticism
      - History, political history, political philosophy

      EXCLUDE (low score):
      - Personal/lifestyle content
      - Mundane startup/VC content without a broader angle
      - Pure PR/press releases without real substance
      - Stories we've already covered recently (check recent coverage below)
    CRITERIA
  end

  def abbreviated_voice
    <<~VOICE
      ## Editorial Voice (Garry's List)

      Direct, high-momentum, builder-first. Strong thesis up front.
      Ground claims in specifics — names, numbers, what actually happened.
      Juxtapose rhetoric vs reality. Surface non-obvious angles.
      No hedging, no consultant-speak, no vibes-only moralizing.
      Clear calls to action when appropriate.
    VOICE
  end

  def channel_context(channel)
    parts = []

    if channel.summary.present?
      parts << "RECENT COVERAGE (what we've already written about):\n#{channel.summary}"
    end

    recent_posts = channel.posts.published.order(published_at: :desc).limit(10)
    if recent_posts.any?
      titles = recent_posts.map { |p| "- #{p.title}" }.join("\n")
      parts << "RECENT POST TITLES:\n#{titles}"
    end

    parts.join("\n\n")
  end

  def format_articles(articles)
    articles.map.with_index(1) do |article, i|
      lines = ["[Article #{i} — ID: #{article.id}]"]
      lines << "Title: #{article.title}" if article.title.present?
      lines << "URL: #{article.url}"
      lines << "Published: #{article.published_date&.strftime('%Y-%m-%d')}" if article.published_date
      lines << "Author: #{article.author}" if article.author.present?
      lines << "Summary: #{article.exa_summary}" if article.exa_summary.present?
      lines << "Text:\n#{article.exa_text.to_s.truncate(3000)}" if article.exa_text.present?
      lines.join("\n")
    end.join("\n\n---\n\n")
  end

  def briefing_tool
    {
      name: "produce_briefing",
      description: "Produce editorial briefing with scored story clusters",
      input_schema: {
        type: "object",
        properties: {
          clusters: {
            type: "array",
            items: {
              type: "object",
              properties: {
                headline: {
                  type: "string",
                  description: "Sharp, specific headline for this story angle"
                },
                angle: {
                  type: "string",
                  description: "Story angle (e.g., 'policy impact', 'community reaction', 'follow the money')"
                },
                why_interesting: {
                  type: "string",
                  description: "1-2 sentences: why an admin should care about this right now"
                },
                worthiness_score: {
                  type: "integer",
                  description: "0-100 worthiness score. 80+ = must cover, 50-79 = interesting, 40-49 = marginal, <40 = skip"
                },
                article_ids: {
                  type: "array",
                  items: { type: "integer" },
                  description: "IDs of articles in this cluster"
                },
                evidence_preview: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      title: { type: "string" },
                      url: { type: "string" },
                      date: { type: "string" },
                      key_quote: { type: "string", description: "Most telling quote from this article" }
                    },
                    required: %w[title url]
                  },
                  description: "Key evidence from articles for quick admin scanning"
                },
                editorial_brief: {
                  type: "string",
                  description: "Full editorial suggestion: factual core, angle, which sources to emphasize, what to dig deeper on"
                }
              },
              required: %w[headline worthiness_score article_ids]
            }
          }
        },
        required: ["clusters"]
      }
    }
  end
end
