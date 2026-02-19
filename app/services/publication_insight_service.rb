# Generates AI editorial observations for a publication.
# Aggregates v2 analysis data, formats as structured prompt, calls Sonnet.
#
# Stats are computed independently from the controller (different output shapes —
# service produces text summaries for the LLM prompt, controller produces
# structured arrays/hashes for the view).
#
# Usage:
#   PublicationInsightService.new(publication).generate!
#   # => PublicationInsight (completed) or nil (< 20 articles)
class PublicationInsightService
  include VerboseLogging

  MIN_ARTICLES = 20

  SYSTEM_PROMPT = <<~PROMPT.freeze
    You are a media analyst. Given aggregated statistics about a news publication's
    coverage, identify 3-5 notable patterns, correlations, or editorial tendencies.

    Guidelines:
    - Be specific and cite numbers from the data provided.
    - Each observation should be 1-2 sentences.
    - Focus on surprising or revealing patterns, not obvious facts.
    - Look for correlations (e.g., writers with highest bias also having highest quality).
    - Note any concerning editorial patterns (e.g., consistently one-sided sourcing).
    - Highlight differences between writers that reveal editorial tendencies.
  PROMPT

  def initialize(publication)
    @publication = publication
  end

  def generate!
    stats = collect_stats
    if stats[:total_analyzed] < MIN_ARTICLES
      log "[PublicationInsightService].generate! - skipping #{@publication.name}: only #{stats[:total_analyzed]} articles (need #{MIN_ARTICLES})"
      return nil
    end

    insight = PublicationInsight.find_or_initialize_by(publication: @publication)
    insight.update!(status: "generating")

    log "[PublicationInsightService].generate! - generating for #{@publication.name} (#{stats[:total_analyzed]} articles)"

    observations = call_llm(stats)

    insight.update!(
      status: "completed",
      observations: observations,
      stats_snapshot: stats,
      model_used: "sonnet",
      generated_at: Time.current,
      last_error: nil
    )

    log "[PublicationInsightService].generate! - completed: #{observations.length} observations"
    insight
  rescue => e
    log "[PublicationInsightService].generate! - failed: #{e.class}: #{e.message}"
    insight = PublicationInsight.find_or_initialize_by(publication: @publication)
    insight.update!(status: "failed", last_error: e.message)
    raise
  end

  private

  def collect_stats
    rows = ArticleAnalysis.completed.where(publication_id: @publication.id)
      .pluck(:figure_sentiments, :topic_tags, :violation_scores,
             :sourcing_analysis, :quality_score, :bias_score)

    bias_scores = rows.map { |r| r[5] }.compact
    quality_scores = rows.map { |r| r[4] }.compact

    {
      publication_name: @publication.name,
      total_analyzed: rows.length,
      avg_bias: bias_scores.empty? ? 0 : (bias_scores.sum.to_f / bias_scores.length).round,
      avg_quality: quality_scores.empty? ? 0 : (quality_scores.sum.to_f / quality_scores.length).round,
      one_sided_pct: compute_one_sided_pct(rows),
      quality_distribution: compute_quality_dist_text(rows),
      top_revered: compute_figure_text(rows, "positive"),
      top_hated: compute_figure_text(rows, "negative"),
      top_violations: compute_violation_text(rows),
      top_topics: compute_topic_text(rows),
      writer_summary: compute_writer_summary
    }
  end

  def compute_one_sided_pct(rows)
    total = rows.length
    return 0 if total == 0
    one_sided = rows.count { |r| r[3].is_a?(Hash) && r[3]["one_sided"] == true }
    ((one_sided.to_f / total) * 100).round
  end

  def compute_quality_dist_text(rows)
    tiers = Hash.new(0)
    rows.each do |r|
      score = r[4]
      next unless score
      label = ArticleAnalysis.quality_label(score)
      tiers[label] += 1
    end
    total = rows.length.to_f
    return "no data" if total == 0
    %w[excellent good fair poor very_poor].map { |t|
      pct = ((tiers[t] || 0) / total * 100).round
      "#{t}: #{pct}%"
    }.join(", ")
  end

  def compute_figure_text(rows, direction)
    figure_data = Hash.new { |h, k| h[k] = { count: 0, total: 0 } }
    rows.each do |r|
      Array.wrap(r[0]).each do |fs|
        next unless fs.is_a?(Hash)
        name = fs["name"] || fs[:name]
        next if name.blank?
        figure_data[name][:total] += 1
        figure_data[name][:count] += 1 if (fs["sentiment"] || fs[:sentiment]) == direction
      end
    end
    figure_data
      .select { |_, d| d[:total] >= 2 && d[:count].to_f / d[:total] >= 0.5 }
      .sort_by { |_, d| -d[:count] }
      .first(5)
      .map { |name, d| "#{name} (#{d[:count]}/#{d[:total]} #{direction})" }
      .join(", ")
      .presence || "none"
  end

  def compute_violation_text(rows)
    counts = Hash.new(0)
    rows.each do |r|
      next unless r[2].is_a?(Hash)
      r[2].each do |key, data|
        next unless data.is_a?(Hash) && data["severity"].to_i > 0
        counts[key] += 1
      end
    end
    total = rows.length.to_f
    counts.sort_by { |_, c| -c }.first(5).map { |k, c|
      "#{k.humanize} (#{((c / total) * 100).round}%)"
    }.join(", ").presence || "none"
  end

  def compute_topic_text(rows)
    counts = Hash.new(0)
    rows.each do |r|
      Array.wrap(r[1]).each { |tag| counts[tag] += 1 }
    end
    total = rows.length.to_f
    counts.sort_by { |_, c| -c }.first(5).map { |tag, c|
      "#{tag.humanize} (#{((c / total) * 100).round}%)"
    }.join(", ").presence || "none"
  end

  def compute_writer_summary
    writer_stats = ArticleAnalysis.writer_stats(@publication.id).to_a
    return "no writer data" if writer_stats.empty?
    top_biased = writer_stats.max_by { |ws| ws.avg_bias.to_f.abs }
    top_neutral = writer_stats.min_by { |ws| ws.avg_bias.to_f.abs }
    top_quality = writer_stats.max_by { |ws| ws.respond_to?(:avg_quality) ? ws.avg_quality.to_f : 0 }
    "Most biased: #{top_biased.author} (bias=#{top_biased.avg_bias}), " \
    "Most neutral: #{top_neutral.author} (bias=#{top_neutral.avg_bias}), " \
    "Highest quality: #{top_quality.author}"
  end

  def call_llm(stats)
    prompt = build_prompt(stats)
    response = AnthropicAdapter.new.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: prompt }]
    )
    parse_observations(response[:content])
  end

  def build_prompt(stats)
    <<~PROMPT
      Publication: #{stats[:publication_name]}
      Articles analyzed: #{stats[:total_analyzed]}
      Average bias: #{stats[:avg_bias]} (scale: -100 far left to +100 far right)
      Average quality: #{stats[:avg_quality]} (scale: 0-100)
      One-sided sourcing: #{stats[:one_sided_pct]}%

      Quality distribution: #{stats[:quality_distribution]}

      Top 5 most positively portrayed figures: #{stats[:top_revered]}
      Top 5 most negatively portrayed figures: #{stats[:top_hated]}

      Top violations (journalism standards): #{stats[:top_violations]}
      Top topics: #{stats[:top_topics]}

      Writer summary: #{stats[:writer_summary]}

      Identify 3-5 notable patterns or editorial tendencies.
    PROMPT
  end

  # Parse numbered/bulleted list into array of observation strings
  def parse_observations(content)
    return [] if content.blank?
    content.split("\n")
      .map(&:strip)
      .reject(&:blank?)
      .map { |line| line.sub(/^\d+\.\s*/, "").sub(/^[-*•]\s*/, "") }
      .reject(&:blank?)
      .first(5)
  end
end
