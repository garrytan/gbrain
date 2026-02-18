# A person mentioned or quoted in news articles ("public figure").
# Canonical record — one Figure per person across all articles.
# Deduplication via canonical_name (lowercased, stripped).
#
# Optional person_id FK for future linking to Person (political candidates).

class Figure < ApplicationRecord
  belongs_to :person, optional: true
  has_many :article_figure_mentions, dependent: :destroy
  has_many :article_analyses, through: :article_figure_mentions

  validates :name, :canonical_name, :slug, presence: true
  validates :canonical_name, uniqueness: true
  validates :slug, uniqueness: true

  before_validation :set_canonical_name, :generate_slug

  # ─────────────────────────────────────────────────────────
  # Scopes
  # ─────────────────────────────────────────────────────────

  # All figures with computed mention count and avg bias (for index pages)
  scope :with_mention_stats, -> {
    left_joins(article_figure_mentions: :article_analysis)
      .where(article_analyses: { status: "completed" })
      .group("figures.id")
      .select(
        "figures.*",
        "COUNT(article_figure_mentions.id) as mention_count",
        "ROUND(AVG(article_analyses.bias_score)) as avg_bias",
        "ROUND(AVG(article_analyses.quality_score)) as avg_quality"
      )
      .order(Arel.sql("COUNT(article_figure_mentions.id) DESC"))
  }

  scope :by_mention_count, -> {
    left_joins(:article_figure_mentions)
      .group(:id)
      .order(Arel.sql("COUNT(article_figure_mentions.id) DESC"))
  }

  scope :search, ->(query) {
    where("figures.name ILIKE ?", "%#{sanitize_sql_like(query)}%") if query.present?
  }

  # ─────────────────────────────────────────────────────────
  # Find-or-create with dedup
  # ─────────────────────────────────────────────────────────

  def self.find_or_create_by_name(name, affiliation: nil)
    canonical = canonicalize(name)
    return nil if canonical.blank?

    figure = find_by(canonical_name: canonical)
    if figure
      # Update affiliation if we got a better one
      figure.update!(affiliation: affiliation) if affiliation.present? && figure.affiliation.blank?
      return figure
    end

    create!(name: name.strip.squish, canonical_name: canonical, affiliation: affiliation)
  rescue ActiveRecord::RecordNotUnique
    find_by!(canonical_name: canonical)
  end

  def self.canonicalize(name)
    name&.strip&.squish&.downcase.presence
  end

  # ─────────────────────────────────────────────────────────
  # Per-publication breakdown
  # ─────────────────────────────────────────────────────────

  def publication_stats
    article_analyses.where(status: "completed")
      .joins(:publication)
      .group("publications.id")
      .select(
        "publications.*",
        "COUNT(*) as mention_count",
        "ROUND(AVG(article_analyses.bias_score)) as avg_bias",
        "ROUND(AVG(article_analyses.quality_score)) as avg_quality"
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
    while Figure.where.not(id: id).exists?(slug: slug)
      self.slug = "#{base_slug}-#{counter}"
      counter += 1
    end
  end
end
