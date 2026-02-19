require "ostruct"

# Aggregates publication-level analytics from a single consolidated pluck.
# Extracted from Admin::NewsBiasController to keep the controller thin
# and make aggregation logic independently unit-testable.
class PublicationAnalyticsService
  ROW_KEYS = %i[
    id content_source_id bias_score quality_score figure_sentiments
    topic_tags violation_scores sourcing_analysis bias_sub_scores
    quality_sub_scores author title source_url
    analysis_mode commentary_quality_score commentary_violation_scores
    commentary_quality_sub_scores
  ].freeze

  def initialize(publication)
    @publication = publication
  end

  def compute_all
    rows = fetch_rows
    writer_stats_raw = ArticleAnalysis.writer_stats(@publication.id).to_a
    writer_stats = split_writer_stats(writer_stats_raw)

    {
      stats: compute_stats(rows),
      figure_rankings: compute_figure_rankings(rows),
      topic_distribution: compute_topic_distribution(rows),
      violation_fingerprint: compute_violation_fingerprint(rows),
      quality_distribution: compute_quality_distribution(rows),
      egregious_articles: compute_egregious_articles(rows),
      writer_stats: writer_stats,
      writer_rankings: compute_writer_rankings(writer_stats),
      writer_profiles: compute_writer_spider_overlays(rows, writer_stats.first(5)),
      commentary_stats: compute_commentary_stats(rows),
      dual_scan_stats: compute_dual_scan_stats(rows)
    }
  end

  private

  def fetch_rows
    ArticleAnalysis.completed
      .where(publication_id: @publication.id)
      .joins(:content_source)
      .pluck(
        "article_analyses.id",
        "article_analyses.content_source_id",
        "article_analyses.bias_score",
        "article_analyses.quality_score",
        "article_analyses.figure_sentiments",
        "article_analyses.topic_tags",
        "article_analyses.violation_scores",
        "article_analyses.sourcing_analysis",
        "article_analyses.bias_sub_scores",
        "article_analyses.quality_sub_scores",
        "content_sources.author",
        "content_sources.title",
        "content_sources.source_url",
        "article_analyses.analysis_mode",
        "article_analyses.commentary_quality_score",
        "article_analyses.commentary_violation_scores",
        "article_analyses.commentary_quality_sub_scores"
      ).map { |row| ROW_KEYS.zip(row).to_h }
  end

  def compute_stats(rows)
    bias_scores = rows.map { |r| r[:bias_score] }.compact
    quality_scores = rows.map { |r| r[:quality_score] }.compact
    one_sided = rows.count { |r| r[:sourcing_analysis].is_a?(Hash) && r[:sourcing_analysis]["one_sided"] == true }
    {
      total_analyzed: rows.length,
      avg_bias: bias_scores.empty? ? 0 : (bias_scores.sum.to_f / bias_scores.length).round,
      avg_quality: quality_scores.empty? ? 0 : (quality_scores.sum.to_f / quality_scores.length).round,
      total_articles: @publication.content_sources.articles.count,
      unworthy_count: ArticleAnalysis.where(publication_id: @publication.id, status: "unworthy").count,
      one_sided_pct: rows.length > 0 ? ((one_sided.to_f / rows.length) * 100).round : 0
    }
  end

  def compute_figure_rankings(rows)
    figure_data = Hash.new { |h, k| h[k] = { raw_names: Hash.new(0), sentiments: [], intensities: [] } }
    rows.each do |row|
      Array.wrap(row[:figure_sentiments]).each do |fs|
        next unless fs.is_a?(Hash)
        name = fs["name"] || fs[:name]
        next if name.blank?
        normalized = name.strip.squish.downcase
        figure_data[normalized][:raw_names][name] += 1
        figure_data[normalized][:sentiments] << (fs["sentiment"] || fs[:sentiment])
        figure_data[normalized][:intensities] << (fs["intensity"] || fs[:intensity]).to_i
      end
    end
    { revered: rank_figures(figure_data, "positive", 20),
      hated: rank_figures(figure_data, "negative", 20) }
  end

  def rank_figures(figure_data, direction, limit)
    figure_data
      .select { |_, d| d[:sentiments].length >= 2 }
      .map { |_normalized, d|
        count = d[:sentiments].count { |s| s == direction }
        total = d[:sentiments].length
        pct = (count.to_f / total * 100).round
        display_name = d[:raw_names].max_by { |_, c| c }.first
        avg_intensity = d[:intensities].empty? ? 0 : (d[:intensities].sum.to_f / d[:intensities].length).round(1)
        { name: display_name, count: count, total: total, pct: pct, avg_intensity: avg_intensity }
      }
      .select { |f| f[:pct] >= 50 }
      .sort_by { |f| [-f[:count], -f[:pct]] }
      .first(limit)
  end

  def compute_topic_distribution(rows)
    counts = Hash.new(0)
    rows.each { |r| Array.wrap(r[:topic_tags]).each { |tag| counts[tag] += 1 } }
    total = rows.length.to_f
    return [] if total == 0
    counts.sort_by { |_, c| -c }.first(12).map { |tag, c|
      { tag: tag, count: c, pct: ((c / total) * 100).round }
    }
  end

  def compute_violation_fingerprint(rows)
    severity_sums = Hash.new(0.0)
    severity_counts = Hash.new(0)
    rows.each do |r|
      next unless r[:violation_scores].is_a?(Hash)
      r[:violation_scores].each do |key, data|
        next unless data.is_a?(Hash)
        sev = data["severity"].to_i
        next if sev == 0
        severity_sums[key] += sev
        severity_counts[key] += 1
      end
    end
    total = rows.length.to_f
    return [] if total == 0
    severity_sums.sort_by { |_, s| -s }.first(10).map { |key, _|
      avg = (severity_sums[key] / total).round(1)
      { violation: key, avg_severity: avg, count: severity_counts[key], total: rows.length }
    }
  end

  def compute_quality_distribution(rows)
    tiers = Hash.new(0)
    rows.each do |r|
      score = r[:quality_score]
      next unless score
      tiers[ArticleAnalysis.quality_label(score)] += 1
    end
    total = rows.length.to_f
    return {} if total == 0
    %w[excellent good fair poor very_poor].to_h { |t|
      [t, { count: tiers[t] || 0, pct: ((tiers[t] || 0) / total * 100).round }]
    }
  end

  def compute_egregious_articles(rows)
    rows.filter_map { |r|
      next unless r[:violation_scores].is_a?(Hash)
      total_severity = r[:violation_scores].values.sum { |d| d.is_a?(Hash) ? d["severity"].to_i : 0 }
      next if total_severity < 3
      { analysis_id: r[:id], content_source_id: r[:content_source_id],
        bias_score: r[:bias_score], quality_score: r[:quality_score],
        total_severity: total_severity,
        title: r[:title], source_url: r[:source_url], author: r[:author] }
    }.sort_by { |a| -a[:total_severity] }.first(10)
  end

  def compute_commentary_stats(rows)
    commentary_rows = rows.select { |r| r[:analysis_mode].in?(%w[commentary dual]) && r[:commentary_quality_score].present? }
    return { total: 0, avg_quality: 0, violation_fingerprint: [] } if commentary_rows.empty?

    scores = commentary_rows.map { |r| r[:commentary_quality_score] }

    # Commentary violation fingerprint — average severity (0-3 scale)
    severity_sums = Hash.new(0.0)
    severity_counts = Hash.new(0)
    commentary_rows.each do |r|
      next unless r[:commentary_violation_scores].is_a?(Hash)
      r[:commentary_violation_scores].each do |key, data|
        next unless data.is_a?(Hash)
        sev = data["severity"].to_i
        next if sev == 0
        severity_sums[key] += sev
        severity_counts[key] += 1
      end
    end
    total = commentary_rows.length.to_f
    fingerprint = severity_sums.sort_by { |_, s| -s }.first(10).map { |key, _|
      avg = (severity_sums[key] / total).round(1)
      { violation: key, avg_severity: avg, count: severity_counts[key], total: commentary_rows.length }
    }

    {
      total: commentary_rows.length,
      avg_quality: (scores.sum.to_f / scores.length).round,
      violation_fingerprint: fingerprint
    }
  end

  def compute_dual_scan_stats(rows)
    dual_rows = rows.select { |r| r[:analysis_mode] == "dual" }
    return { total: 0, mislabeled_advocacy: 0 } if dual_rows.empty?

    # Mislabeled advocacy: news quality < 40 AND commentary quality >= 60
    mislabeled = dual_rows.count { |r|
      r[:quality_score].to_i < 40 && r[:commentary_quality_score].to_i >= 60
    }

    {
      total: dual_rows.length,
      mislabeled_advocacy: mislabeled
    }
  end

  def compute_writer_rankings(writer_stats)
    qualified = writer_stats.select { |w| w.article_count >= 3 }
    { most_biased: qualified.sort_by { |w| -w.avg_bias.abs }.first(5),
      most_neutral: qualified.sort_by { |w| w.avg_bias.abs }.first(5),
      highest_quality: qualified.sort_by { |w| -w.avg_quality }.first(5),
      lowest_quality: qualified.sort_by { |w| w.avg_quality }.first(5) }
  end

  def compute_writer_spider_overlays(all_rows, top_writers)
    top_writers.filter_map do |ws|
      canonical = Writer.canonicalize(ws.author)
      writer_rows = all_rows.select do |row|
        author = row[:author]
        next false if author.blank?
        Writer.split_author_string(author).any? { |n| Writer.canonicalize(n) == canonical }
      end
      next if writer_rows.length < 3

      { name: ws.author, profile: {
        article_count: writer_rows.length,
        spider_bias: avg_sub_scores(writer_rows, :bias_sub_scores),
        spider_quality: avg_sub_scores(writer_rows, :quality_sub_scores)
      } }
    end
  end

  def avg_sub_scores(rows, key)
    all_keys = rows.filter_map { |r| r[key] }.flat_map(&:keys).uniq
    return {} if all_keys.empty?
    all_keys.to_h { |k|
      values = rows.filter_map { |r| r[key]&.dig(k) }
      avg = values.empty? ? 0 : (values.sum.to_f / values.length).round(1)
      [k, avg]
    }
  end

  # Splits combo author rows ("Joe Eskenazi, Lydia Chávez") into individual
  # writer entries, merging article counts and averaging bias/quality scores.
  def split_writer_stats(stats)
    commentary_only = @publication.outlet_mode == "commentary"
    individual = Hash.new { |h, k| h[k] = { article_count: 0, bias_scores: [], quality_scores: [] } }

    stats.each do |ws|
      names = Writer.split_author_string(ws.author)
      names = [ws.author] if names.empty?

      quality = commentary_only ? ws.try(:avg_commentary_quality).to_f : ws.avg_quality.to_f

      names.each do |name|
        canonical = Writer.canonicalize(name)
        individual[canonical][:name] ||= name
        individual[canonical][:article_count] += ws.article_count.to_i
        individual[canonical][:bias_scores] << ws.avg_bias.to_f
        individual[canonical][:quality_scores] << quality
      end
    end

    individual.values.map do |data|
      OpenStruct.new(
        author: data[:name],
        article_count: data[:article_count],
        avg_bias: (data[:bias_scores].sum / data[:bias_scores].size).round,
        avg_quality: (data[:quality_scores].sum / data[:quality_scores].size).round
      )
    end.sort_by(&:avg_bias)
  end
end
