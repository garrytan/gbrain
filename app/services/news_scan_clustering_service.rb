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
# Pipeline position:
#   NewsScanJob → NewsScanService → [this service] → NewsScanCluster records
#
class NewsScanClusteringService
  include VerboseLogging
  include ClusterBriefingTool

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
    clusters_data = call_clustering_llm(prompt: prompt)

    unless clusters_data
      log "[NewsScanClusteringService].cluster! - no clusters returned from LLM"
      return []
    end

    persist_clusters(news_scan, channel, clusters_data, articles)
  end

  # Cluster articles by relevance to a specific story.
  # Scores reflect relevance to THIS story, not generic worthiness.
  def cluster_for_story!(news_scan:, story:, articles:)
    log "[NewsScanClusteringService].cluster_for_story! - story=#{story.title.truncate(40)}, articles=#{articles.length}"

    prompt = build_story_prompt(story, articles)
    clusters_data = call_clustering_llm(prompt: prompt)

    unless clusters_data
      log "[NewsScanClusteringService].cluster_for_story! - no clusters returned from LLM"
      return []
    end

    persist_clusters(news_scan, nil, clusters_data, articles, story: story)
  end

  private

  def persist_clusters(news_scan, channel, clusters_data, articles, story: nil)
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
        story: story,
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

  def build_story_prompt(story, articles)
    existing_posts = story.posts.published.order(published_at: :desc).limit(15)
    existing_titles = if existing_posts.any?
      titles = existing_posts.map { |p| "- #{p.title}" }.join("\n")
      "ALREADY COVERED (existing posts in this story):\n#{titles}"
    else
      ""
    end

    <<~PROMPT
      You are an editorial intelligence analyst for Garry's List, a civic
      engagement platform. Your job is to evaluate search results for
      relevance to a specific story we are actively covering.

      ## Story Context

      TITLE: #{story.title}
      #{"SUMMARY: #{story.tldr}" if story.tldr.present?}

      #{existing_titles}

      #{abbreviated_voice}

      ## New Articles from Today's Scan

      #{format_articles(articles)}

      ## Instructions

      Cluster these articles by relevance to the story "#{story.title}".
      Score each cluster 0-100 based on RELEVANCE TO THIS STORY:
      - 80-100: Directly advances or updates the story. Must cover.
      - 50-79: Related to the story's themes. Worth considering.
      - 40-49: Tangentially related. Marginal value.
      - <40: Not relevant to this story. Will be auto-dismissed.

      For each cluster:
      1. Score by relevance to THIS story (not generic newsworthiness)
      2. Write "why_interesting" — how this cluster relates to or advances the story
      3. Write "editorial_brief" — how these articles could be worked into the story:
         - What new information they add
         - How they connect to existing coverage
         - What angle to pursue
      4. Extract evidence_preview with key quotes
      5. Include article_ids for articles in this cluster

      Do NOT include articles that are unrelated to "#{story.title}".
      Score ruthlessly by story relevance. Below 40 = auto-dismissed.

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
end
