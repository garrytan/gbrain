# Computes a comprehensive writer profile from their ArticleAnalysis records.
#
# Aggregates v2 analysis data across all articles by a writer to produce:
#   - Spider chart data (avg bias/quality sub-scores)
#   - Hobby horses (topics with disproportionate coverage)
#   - Consistent targets (figures with negative sentiment >60%)
#   - Sacred cows (figures with positive sentiment >60%)
#   - Core beliefs (implied beliefs appearing in >30% of articles)
#   - Violation fingerprint (most common violations)
#   - Go-to sources (most-quoted figures across articles)
#
# ┌──────────────────────────────────────────────────────────┐
# │ WriterProfileService.new(writer).compute                 │
# │                                                          │
# │  1. Load all completed analyses (single SQL query)       │
# │  2. Aggregate sub-scores → spider chart data             │
# │  3. Count topic_tags → hobby horses                      │
# │  4. Aggregate figure_sentiments → targets / sacred cows  │
# │  5. Cluster implied_beliefs (Haiku LLM) → core beliefs   │
# │  6. Count violation_scores → violation fingerprint       │
# │  7. Count quoted figures → go-to sources                 │
# └──────────────────────────────────────────────────────────┘
#
# Usage:
#   profile = WriterProfileService.new(writer).compute
#   profile[:spider_bias]     # => {"source_selection" => 75, ...}
#   profile[:hobby_horses]    # => [{"topic" => "policing", "count" => 8, "pct" => 80}]
#   profile[:targets]         # => [{"name" => "SFPOA", "negative_pct" => 90, ...}]
class WriterProfileService
  include VerboseLogging

  # Minimum articles needed for meaningful profile
  MIN_ARTICLES = 3
  # Minimum mentions to count a figure as a target/sacred cow
  MIN_FIGURE_MENTIONS = 2
  # Threshold for "core belief" (appears in this % of articles)
  BELIEF_THRESHOLD = 0.30
  # Threshold for "contrarian view" (shared by < this % of other writers)
  CONTRARIAN_THRESHOLD = 0.10
  # Threshold for consistent target/sacred cow
  SENTIMENT_THRESHOLD = 0.60

  def initialize(writer, publication: nil)
    @writer = writer
    @publication = publication
  end

  def compute
    analyses = load_analyses
    return empty_profile if analyses.length < MIN_ARTICLES

    {
      article_count: analyses.length,
      avg_bias: avg(analyses.map(&:bias_score)),
      avg_quality: avg(analyses.map(&:quality_score)),
      bias_range: [analyses.map(&:bias_score).compact.min, analyses.map(&:bias_score).compact.max],
      spider_bias: compute_spider_avg(analyses, :bias_sub_scores),
      spider_quality: compute_spider_avg(analyses, :quality_sub_scores),
      hobby_horses: compute_hobby_horses(analyses),
      targets: compute_sentiment_figures(analyses, "negative"),
      sacred_cows: compute_sentiment_figures(analyses, "positive"),
      core_beliefs: compute_core_beliefs(analyses),
      violation_fingerprint: compute_violation_fingerprint(analyses),
      go_to_sources: compute_go_to_sources(analyses),
      missing_source_bench: compute_missing_sources(analyses)
    }
  end

  private

  # Loads all completed analyses where this writer appears in the byline
  # (primary or co-author). Uses Ruby-side canonical matching for zero
  # false matches — no ILIKE edge cases.
  #
  # Perf: Loads all completed analyses for the publication into memory,
  # then filters. Typical count is <2000 per publication.
  def load_analyses
    writer_canonical = Writer.canonicalize(@writer.name)

    scope = ArticleAnalysis.completed.joins(:content_source)
    scope = scope.where(publication_id: @publication.id) if @publication

    scope.select(
      "article_analyses.id, article_analyses.bias_score, article_analyses.quality_score, " \
      "article_analyses.bias_sub_scores, article_analyses.quality_sub_scores, " \
      "article_analyses.violation_scores, article_analyses.figure_sentiments, " \
      "article_analyses.topic_tags, article_analyses.implied_beliefs, " \
      "article_analyses.sourcing_analysis, article_analyses.content_source_id, " \
      "content_sources.author as source_author"
    ).to_a.select do |a|
      next false if a.source_author.blank?
      Writer.split_author_string(a.source_author).any? { |name| Writer.canonicalize(name) == writer_canonical }
    end
  end

  def empty_profile
    {
      article_count: 0, avg_bias: 0, avg_quality: 0, bias_range: [0, 0],
      spider_bias: {}, spider_quality: {},
      hobby_horses: [], targets: [], sacred_cows: [],
      core_beliefs: [], violation_fingerprint: [],
      go_to_sources: [], missing_source_bench: []
    }
  end

  # ─────────────────────────────────────────────────────────
  # Spider chart averages
  # ─────────────────────────────────────────────────────────

  def compute_spider_avg(analyses, sub_score_field)
    all_scores = analyses.map { |a| a.send(sub_score_field) }.compact.reject(&:blank?)
    return {} if all_scores.empty?

    # Collect all axis keys
    keys = all_scores.flat_map(&:keys).uniq
    result = {}
    keys.each do |key|
      values = all_scores.map { |s| s[key] }.compact
      result[key] = avg(values)
    end
    result
  end

  # ─────────────────────────────────────────────────────────
  # Hobby horses: topics with disproportionate coverage
  # ─────────────────────────────────────────────────────────

  def compute_hobby_horses(analyses)
    total = analyses.length.to_f
    tag_counts = Hash.new(0)

    analyses.each do |a|
      Array.wrap(a.topic_tags).each { |tag| tag_counts[tag] += 1 }
    end

    tag_counts.map { |tag, count|
      { "topic" => tag, "count" => count, "pct" => (count / total * 100).round }
    }.sort_by { |h| -h["count"] }
  end

  # ─────────────────────────────────────────────────────────
  # Targets / Sacred cows: per-figure sentiment aggregation
  # ─────────────────────────────────────────────────────────

  def compute_sentiment_figures(analyses, sentiment_direction)
    # Collect all figure sentiments across articles
    figure_data = Hash.new { |h, k| h[k] = { sentiments: [], intensities: [] } }
    writer_canonical = Writer.canonicalize(@writer.name)

    analyses.each do |a|
      Array.wrap(a.figure_sentiments).each do |fs|
        next unless fs.is_a?(Hash)
        name = fs["name"] || fs[:name]
        next if name.blank?
        # Skip the writer themselves
        next if Writer.canonicalize(name) == writer_canonical

        sentiment = fs["sentiment"] || fs[:sentiment]
        intensity = (fs["intensity"] || fs[:intensity]).to_i
        figure_data[name][:sentiments] << sentiment
        figure_data[name][:intensities] << intensity
      end
    end

    # Filter to figures with enough mentions and consistent sentiment
    figure_data.filter_map { |name, data|
      total = data[:sentiments].length
      next if total < MIN_FIGURE_MENTIONS

      matching = data[:sentiments].count { |s| s == sentiment_direction }
      pct = matching.to_f / total
      next if pct < SENTIMENT_THRESHOLD

      avg_intensity = avg(data[:intensities].select.with_index { |_, i| data[:sentiments][i] == sentiment_direction })

      {
        "name" => name,
        "#{sentiment_direction}_count" => matching,
        "total_mentions" => total,
        "#{sentiment_direction}_pct" => (pct * 100).round,
        "avg_intensity" => avg_intensity
      }
    }.sort_by { |h| -h["#{sentiment_direction}_pct"] }
  end

  # ─────────────────────────────────────────────────────────
  # Core beliefs: implied beliefs appearing in >30% of articles
  # ─────────────────────────────────────────────────────────

  def compute_core_beliefs(analyses)
    all_beliefs = analyses.flat_map { |a| Array.wrap(a.implied_beliefs) }
                          .select { |b| b.is_a?(String) && b.present? }
    return [] if all_beliefs.empty?

    # Cluster similar beliefs via Haiku if we have enough
    if all_beliefs.length > 3
      clusters = cluster_beliefs(all_beliefs)
    else
      clusters = all_beliefs.map { |b| { "label" => b, "count" => 1 } }
    end

    total = analyses.length.to_f
    clusters.select { |c| c["count"].to_f / total >= BELIEF_THRESHOLD }
            .sort_by { |c| -c["count"] }
  end

  # Lightweight Haiku call to cluster semantically similar beliefs
  def cluster_beliefs(beliefs)
    log "[WriterProfileService].cluster_beliefs - #{beliefs.length} beliefs to cluster"

    prompt = <<~PROMPT
      Group these beliefs by semantic similarity. Beliefs that express the same
      underlying idea (even if worded differently) should be in the same group.
      Return a canonical label for each group and the count of beliefs in it.

      BELIEFS:
      #{beliefs.map { |b| "- #{b}" }.join("\n")}
    PROMPT

    tool = {
      name: "cluster_beliefs",
      description: "Group semantically similar beliefs",
      input_schema: {
        type: "object",
        properties: {
          clusters: {
            type: "array",
            items: {
              type: "object",
              properties: {
                label: { type: "string", description: "Canonical label for this belief cluster" },
                count: { type: "integer", description: "Number of beliefs in this cluster" }
              },
              required: %w[label count]
            }
          }
        },
        required: %w[clusters]
      }
    }

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      system: "You are a text clustering assistant. Group similar beliefs together.",
      messages: [{ role: :user, content: prompt }],
      tools: [tool],
      tool_choice: { type: "tool", name: "cluster_beliefs" },
      max_tokens: 1000
    )

    tool_use = response[:tool_use]&.first
    return beliefs.tally.map { |b, c| { "label" => b, "count" => c } } unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.symbolize_keys : input.to_h.symbolize_keys
    Array.wrap(input[:clusters]).select { |c| c.is_a?(Hash) }.map { |c|
      { "label" => c[:label] || c["label"], "count" => (c[:count] || c["count"]).to_i }
    }
  rescue => e
    log "[WriterProfileService].cluster_beliefs - failed: #{e.message}, falling back to exact match"
    beliefs.tally.map { |b, c| { "label" => b, "count" => c } }
  end

  # ─────────────────────────────────────────────────────────
  # Violation fingerprint: most common violations
  # ─────────────────────────────────────────────────────────

  def compute_violation_fingerprint(analyses)
    violation_counts = Hash.new { |h, k| h[k] = { count: 0, severities: [] } }
    total = analyses.length.to_f

    analyses.each do |a|
      next unless a.violation_scores.is_a?(Hash)
      a.violation_scores.each do |key, data|
        next unless data.is_a?(Hash)
        severity = data["severity"].to_i
        next if severity == 0

        violation_counts[key][:count] += 1
        violation_counts[key][:severities] << severity
      end
    end

    violation_counts.map { |key, data|
      {
        "violation" => key,
        "count" => data[:count],
        "pct" => (data[:count] / total * 100).round,
        "avg_severity" => avg(data[:severities])
      }
    }.sort_by { |h| -h["count"] }
     .first(10)
  end

  # ─────────────────────────────────────────────────────────
  # Go-to sources: most-quoted figures across articles
  # ─────────────────────────────────────────────────────────

  def compute_go_to_sources(analyses)
    source_counts = Hash.new(0)
    writer_canonical = Writer.canonicalize(@writer.name)

    analyses.each do |a|
      next unless a.sourcing_analysis.is_a?(Hash)
      sources = a.sourcing_analysis["quoted_sources"]
      next unless sources.is_a?(Array)

      sources.each do |s|
        next unless s.is_a?(Hash)
        name = s["name"]
        next if name.blank?
        # Skip the writer's own name (LLM sometimes extracts author as a source)
        next if Writer.canonicalize(name) == writer_canonical
        source_counts[name] += 1
      end
    end

    source_counts.map { |name, count|
      { "name" => name, "count" => count }
    }.sort_by { |h| -h["count"] }
     .first(10)
  end

  # ─────────────────────────────────────────────────────────
  # Missing source bench: common source types never quoted
  # ─────────────────────────────────────────────────────────

  # Junk patterns the LLM returns when it can't assess an article (photo posts, videos, empty content)
  JUNK_PERSPECTIVE_PATTERNS = [
    /unknown/i, /cannot assess/i, /no article content/i, /no content/i,
    /not applicable/i, /n\/a/i, /none/i, /context about/i, /unable to/i,
    /insufficient/i, /no text/i
  ].freeze

  def compute_missing_sources(analyses)
    all_missing = Hash.new(0)

    analyses.each do |a|
      next unless a.sourcing_analysis.is_a?(Hash)
      perspectives = a.sourcing_analysis["missing_perspectives"]
      next unless perspectives.is_a?(Array)

      perspectives.each do |p|
        next unless p.is_a?(String) && p.present?
        next if JUNK_PERSPECTIVE_PATTERNS.any? { |pat| pat.match?(p) }
        all_missing[p] += 1
      end
    end

    all_missing.sort_by { |_, count| -count }
               .first(5)
               .map { |perspective, count| { "perspective" => perspective, "count" => count } }
  end

  def avg(values)
    values = values.compact
    return 0 if values.empty?
    (values.sum.to_f / values.length).round(1)
  end
end
