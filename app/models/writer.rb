# Canonical writer record for news bias analysis.
# Deduplicates author strings across articles via canonical_name.
# Same pattern as Figure/Entity.
#
# Associations:
#   has_many :content_sources (articles they wrote)
#   has_many :article_analyses (denormalized for fast aggregation)
#   belongs_to :publication (primary publication, optional)
#
# Usage:
#   Writer.find_or_create_by_name("Joe Eskenazi")
#   Writer.find_or_create_by_name("joe eskenazi")  # → same record
#   Writer.link_all!  # backfill writer_id on ContentSources + ArticleAnalyses
class Writer < ApplicationRecord
  # == Data Documentation ==
  # Journalist/author tracked for coverage analysis and bias detection.
  #
  # == Key Columns ==
  # name: string.
  # canonical_name: string.
  # slug: string.
  # publication_id: integer (nullable).
  # bio: text (nullable).
  # ideological_fingerprint: jsonb (nullable).

  belongs_to :publication, optional: true

  has_many :content_sources, dependent: :nullify
  has_many :article_analyses, dependent: :nullify
  has_many :investigations, dependent: :nullify

  validates :name, :canonical_name, :slug, presence: true
  validates :canonical_name, uniqueness: true
  validates :slug, uniqueness: true

  before_validation :set_canonical_name, :generate_slug

  # ─────────────────────────────────────────────────────────
  # Author string splitting
  # ─────────────────────────────────────────────────────────
  #
  # "Joe Eskenazi, Lydia Chávez" → split on /,|and|&/ → ["Joe Eskenazi", "Lydia Chávez"]
  # '["Liz Le", "adminnewspack"]' → JSON.parse → filter junk → ["Liz Le"]
  # "Staff"                       → filter junk → []

  JUNK_AUTHORS = %w[adminnewspack substack staff newspack].freeze

  def self.split_author_string(author_str)
    return [] if author_str.blank?

    # Handle JSON array strings: '["Liz Le", "adminnewspack"]'
    if author_str.start_with?("[")
      parsed = JSON.parse(author_str) rescue nil
      if parsed.is_a?(Array)
        return parsed.select { |s| s.is_a?(String) }
                     .map(&:strip)
                     .reject { |n| n.blank? || junk_author?(n) }
      end
    end

    # Split on comma, " and ", " & "
    names = author_str.split(/\s*,\s*|\s+and\s+|\s+&\s+/i)
    names.map(&:strip).reject { |n| n.blank? || junk_author?(n) }
  end

  def self.junk_author?(name)
    JUNK_AUTHORS.include?(name.strip.downcase) || name.strip.length < 3
  end

  # ─────────────────────────────────────────────────────────
  # Find or create
  # ─────────────────────────────────────────────────────────

  def self.canonicalize(name)
    name&.strip&.squish&.downcase.presence
  end

  def self.find_or_create_by_name(name, publication: nil)
    canonical = canonicalize(name)
    return nil if canonical.blank?

    writer = find_by(canonical_name: canonical)
    if writer
      writer.update!(publication: publication) if publication.present? && writer.publication.blank?
      return writer
    end

    create!(name: name.strip.squish, canonical_name: canonical, publication: publication)
  rescue ActiveRecord::RecordNotUnique
    find_by!(canonical_name: canonical)
  end

  # ─────────────────────────────────────────────────────────
  # Backfill: link writer_id on all ContentSources + ArticleAnalyses
  # ─────────────────────────────────────────────────────────

  def self.link_all!(logger: nil)
    linked = 0
    skipped = 0
    ContentSource.where.not(author: [nil, ""])
      .where(writer_id: nil)
      .select(:id, :author, :publication_id)
      .find_each do |source|
        names = split_author_string(source.author)
        next (skipped += 1) if names.empty?

        # Create Writer records for ALL authors in the byline
        names.each { |name| find_or_create_by_name(name, publication: source.publication) }

        # FK = first (primary) author
        primary = find_or_create_by_name(names.first, publication: source.publication)
        next (skipped += 1) unless primary

        source.update_column(:writer_id, primary.id)
        linked += 1
      rescue => e
        skipped += 1
        logger&.call("  ⚠ Skipped [ContentSource:#{source.id}] author=#{source.author.inspect}: #{e.message}")
      end

    # Denormalize writer_id onto ArticleAnalyses
    denormalized = ArticleAnalysis.joins(:content_source)
      .where(writer_id: nil)
      .where.not(content_sources: { writer_id: nil })
      .update_all("writer_id = content_sources.writer_id")

    { linked: linked, skipped: skipped, denormalized: denormalized }
  end

  private

  def set_canonical_name
    self.canonical_name = self.class.canonicalize(name) if name.present? && canonical_name.blank?
  end

  def generate_slug
    return if slug.present? || name.blank?

    base_slug = name.parameterize.presence || "writer-#{Digest::SHA256.hexdigest(name)[0, 8]}"
    self.slug = base_slug
    counter = 1
    while Writer.where.not(id: id).exists?(slug: slug)
      self.slug = "#{base_slug}-#{counter}"
      counter += 1
    end
  end
end
