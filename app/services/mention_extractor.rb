# Resolves extracted people/organization names to canonical Figure/Entity records
# and creates ArticleFigureMention/ArticleEntityMention join records.
#
# Idempotent: clears existing mentions first to support re-analysis.
# Propagates sentiment data from figure_sentiments JSONB → join record columns.
#
# Usage:
#   MentionExtractor.extract!(
#     article_analysis,
#     mentioned_figures: [{ name: "Garry Tan", affiliation: "YC CEO", role: "quoted" }],
#     mentioned_entities: [{ name: "Y Combinator", entity_type: "company", role: "mentioned" }]
#   )

class MentionExtractor
  include VerboseLogging

  def self.extract!(article_analysis, mentioned_figures: [], mentioned_entities: [])
    new(article_analysis).extract!(
      mentioned_figures: mentioned_figures,
      mentioned_entities: mentioned_entities
    )
  end

  # Match a canonical name against a figure_sentiments JSONB array.
  # Returns the matching hash (string keys) or nil.
  # Used by both ongoing extraction and backfill.
  def self.match_sentiment(figure_sentiments, canonical_name)
    return nil if figure_sentiments.blank? || canonical_name.blank?

    Array.wrap(figure_sentiments).find do |fs|
      next unless fs.is_a?(Hash)
      name = fs["name"] || fs[:name]
      next if name.blank?
      Figure.canonicalize(name) == canonical_name
    end
  end

  def initialize(article_analysis)
    @analysis = article_analysis
  end

  def extract!(mentioned_figures: [], mentioned_entities: [])
    # Clear existing for idempotent re-analysis
    @analysis.article_figure_mentions.destroy_all
    @analysis.article_entity_mentions.destroy_all

    figures_count = process_figures(mentioned_figures)
    entities_count = process_entities(mentioned_entities)

    log "[MentionExtractor].extract! - #{figures_count} figures, #{entities_count} entities for ArticleAnalysis##{@analysis.id}"

    { figures_count: figures_count, entities_count: entities_count }
  end

  private

  def normalize_framing(value, valid_set)
    valid_set.include?(value) ? value : nil
  end

  def process_figures(figures_data)
    figures_data = Array.wrap(figures_data).select { |f| f.is_a?(Hash) }
    sentiment_json = @analysis.figure_sentiments
    count = 0
    figures_data.each do |fd|
      name = fd[:name] || fd["name"]
      next if name.blank?

      figure = Figure.find_or_create_by_name(
        name,
        affiliation: fd[:affiliation] || fd["affiliation"]
      )
      next unless figure

      # Match sentiment from the Sonnet judgment pass
      matched = self.class.match_sentiment(sentiment_json, figure.canonical_name)

      ArticleFigureMention.create!(
        article_analysis: @analysis,
        figure: figure,
        role: fd[:role] || fd["role"] || "mentioned",
        sentiment: matched&.dig("sentiment"),
        intensity: matched&.dig("intensity"),
        evidence: matched&.dig("evidence"),
        framing: normalize_framing(matched&.dig("framing"), ArticleFigureMention::FRAMINGS)
      )
      count += 1
    rescue ActiveRecord::RecordNotUnique
      # Already linked — skip
      count += 1
    end
    count
  end

  def process_entities(entities_data)
    entities_data = Array.wrap(entities_data).select { |e| e.is_a?(Hash) }
    sentiment_json = @analysis.entity_sentiments
    count = 0
    entities_data.each do |ed|
      name = ed[:name] || ed["name"]
      next if name.blank?

      entity = Entity.find_or_create_by_name(
        name,
        entity_type: ed[:entity_type] || ed["entity_type"]
      )
      next unless entity

      # Match sentiment from the Sonnet judgment pass
      matched = self.class.match_sentiment(sentiment_json, entity.canonical_name)

      ArticleEntityMention.create!(
        article_analysis: @analysis,
        entity: entity,
        role: ed[:role] || ed["role"] || "mentioned",
        sentiment: matched&.dig("sentiment"),
        intensity: matched&.dig("intensity"),
        evidence: matched&.dig("evidence"),
        framing: normalize_framing(matched&.dig("framing"), ArticleEntityMention::FRAMINGS)
      )
      count += 1
    rescue ActiveRecord::RecordNotUnique
      count += 1
    end
    count
  end
end
