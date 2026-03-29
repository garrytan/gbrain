# Aggregates quoted sources from ArticleAnalysis sourcing_analysis JSONB
# across all articles by a writer. Produces a source network showing who
# the writer quotes, how often, and who they never quote.
#
# Usage:
#   network = SourceNetworkService.new(writer).compute
#   network[:quoted_sources]  # => [{name: "Matt Wayne", affiliation: "SFUSD", count: 23}, ...]
#   network[:missing_sources] # => [{perspective: "Asian American parents", count: 5}, ...]
#   network[:total_articles]  # => 47
#
class SourceNetworkService
  MIN_ARTICLES = 3

  def initialize(writer, publication: nil)
    @writer = writer
    @publication = publication
  end

  def compute
    analyses = @writer.article_analyses.completed
    analyses = analyses.where(publication_id: @publication.id) if @publication

    articles = analyses.where.not(sourcing_analysis: nil)
      .pluck(:sourcing_analysis)

    return empty_result if articles.size < MIN_ARTICLES

    source_counts = Hash.new { |h, k| h[k] = { count: 0, affiliations: Set.new } }
    missing_counts = Hash.new(0)
    one_sided_count = 0

    articles.each do |sa|
      next unless sa.is_a?(Hash)

      # Aggregate quoted sources
      quoted = sa["quoted_sources"] || sa[:quoted_sources] || []
      quoted.each do |s|
        name = (s["name"] || s[:name]).to_s.strip.downcase
        next if name.blank?
        source_counts[name][:count] += 1
        affiliation = (s["affiliation"] || s[:affiliation]).to_s.strip
        source_counts[name][:affiliations] << affiliation if affiliation.present?
      end

      # Aggregate missing perspectives
      missing = sa["missing_perspectives"] || sa[:missing_perspectives] || []
      missing.each do |perspective|
        p = perspective.to_s.strip.downcase
        next if p.blank? || junk_perspective?(p)
        missing_counts[p] += 1
      end

      # Count one-sided articles
      one_sided = sa["one_sided"] || sa[:one_sided]
      one_sided_count += 1 if one_sided
    end

    {
      total_articles: articles.size,
      one_sided_count: one_sided_count,
      one_sided_pct: (one_sided_count.to_f / articles.size * 100).round(1),
      quoted_sources: source_counts
        .sort_by { |_name, data| -data[:count] }
        .map { |name, data| { name: name.titleize, affiliation: data[:affiliations].first || "unknown", count: data[:count] } },
      missing_sources: missing_counts
        .sort_by { |_p, count| -count }
        .map { |perspective, count| { perspective: perspective.titleize, count: count } }
    }
  end

  private

  def empty_result
    { total_articles: 0, one_sided_count: 0, one_sided_pct: 0.0, quoted_sources: [], missing_sources: [] }
  end

  # Filter junk perspectives that aren't useful for analysis
  def junk_perspective?(p)
    p.length < 5 || p == "none" || p == "n/a" || p.start_with?("no ")
  end
end
