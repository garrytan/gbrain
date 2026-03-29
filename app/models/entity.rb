# An organization mentioned in news articles ("corporate entity").
# Canonical record — one Entity per organization across all articles.
# Deduplication via canonical_name (lowercased, stripped).
#
# entity_type: company, government, nonprofit, advocacy, media, union, school, other
#
# Optional organization_id FK for future linking to Organization (advocacy groups/PACs).

class Entity < ApplicationRecord
  # == Data Documentation ==
  # Entity.
  #
  # == Key Columns ==
  # name: string.
  # canonical_name: string.
  # slug: string.
  # entity_type: string (nullable).
  # organization_id: integer (nullable).

  belongs_to :organization, optional: true
  has_many :article_entity_mentions, dependent: :destroy
  has_many :article_analyses, through: :article_entity_mentions

  validates :name, :canonical_name, :slug, presence: true
  validates :canonical_name, uniqueness: true
  validates :slug, uniqueness: true

  before_validation :set_canonical_name, :generate_slug

  ENTITY_TYPES = %w[company government nonprofit advocacy media union school other].freeze

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  # Aggregates sentiment data from denormalized columns on article_entity_mentions.
  # Virtual attributes: mention_count, positive_count, negative_count, neutral_count,
  #   avg_intensity, dominant_framing, publication_count
  scope :with_sentiment_stats, -> {
    left_joins(article_entity_mentions: :article_analysis)
      .where(article_analyses: { status: "completed" })
      .group("entities.id")
      .select(
        "entities.*",
        "COUNT(article_entity_mentions.id) as mention_count",
        "COUNT(CASE WHEN article_entity_mentions.sentiment = 'positive' THEN 1 END) as positive_count",
        "COUNT(CASE WHEN article_entity_mentions.sentiment = 'negative' THEN 1 END) as negative_count",
        "COUNT(CASE WHEN article_entity_mentions.sentiment = 'neutral' THEN 1 END) as neutral_count",
        "ROUND(AVG(article_entity_mentions.intensity), 1) as avg_intensity",
        "MODE() WITHIN GROUP (ORDER BY article_entity_mentions.framing) as dominant_framing",
        "COUNT(DISTINCT article_analyses.publication_id) as publication_count"
      )
      .order(Arel.sql("COUNT(article_entity_mentions.id) DESC"))
  }

  scope :by_mention_count, -> {
    left_joins(:article_entity_mentions)
      .group(:id)
      .order(Arel.sql("COUNT(article_entity_mentions.id) DESC"))
  }

  scope :search, ->(query) {
    where("entities.name ILIKE ?", "%#{sanitize_sql_like(query)}%") if query.present?
  }

  # ─────────────────────────────────────────────────────────
  # Find-or-create with dedup
  # ─────────────────────────────────────────────────────────

  def self.find_or_create_by_name(name, entity_type: nil)
    canonical = canonicalize(name)
    return nil if canonical.blank?

    entity = find_by(canonical_name: canonical)
    if entity
      entity.update!(entity_type: entity_type) if entity_type.present? && entity.entity_type.blank?
      return entity
    end

    create!(name: name.strip.squish, canonical_name: canonical, entity_type: entity_type)
  rescue ActiveRecord::RecordNotUnique
    find_by!(canonical_name: canonical)
  end

  def self.canonicalize(name)
    name&.strip&.squish&.downcase.presence
  end

  # ─────────────────────────────────────────────────────────
  # Per-publication breakdown
  # ─────────────────────────────────────────────────────────

  def publication_sentiment_stats
    article_entity_mentions
      .joins(article_analysis: :publication)
      .where(article_analyses: { status: "completed" })
      .group("publications.id, publications.name, publications.slug")
      .select(
        "publications.id, publications.name, publications.slug",
        "COUNT(*) as mention_count",
        "COUNT(CASE WHEN article_entity_mentions.sentiment = 'positive' THEN 1 END) as positive_count",
        "COUNT(CASE WHEN article_entity_mentions.sentiment = 'negative' THEN 1 END) as negative_count",
        "COUNT(CASE WHEN article_entity_mentions.sentiment = 'neutral' THEN 1 END) as neutral_count",
        "ROUND(AVG(article_entity_mentions.intensity), 1) as avg_intensity",
        "MODE() WITHIN GROUP (ORDER BY article_entity_mentions.framing) as dominant_framing",
        "ROUND(AVG(article_analyses.bias_score)) as avg_article_bias"
      )
      .order(Arel.sql("COUNT(*) DESC"))
  end

  def to_s
    name
  end

  private

  def set_canonical_name
    self.canonical_name = self.class.canonicalize(name) if name.present? && canonical_name.blank?
  end

  def generate_slug
    return if slug.present? || name.blank?
    base_slug = name.parameterize
    self.slug = base_slug
    counter = 1
    while Entity.where.not(id: id).exists?(slug: slug)
      self.slug = "#{base_slug}-#{counter}"
      counter += 1
    end
  end
end
