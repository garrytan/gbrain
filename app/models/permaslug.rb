class Permaslug < ApplicationRecord
  # == Data Documentation ==
  # Permanent URL slug for a post. Survives title changes for SEO.
  #
  # == Key Columns ==
  # post_id: integer.
  # primary: boolean.
  # slug: string.

  belongs_to :post

  validates :slug, presence: true, uniqueness: true,
            format: { with: /\A[a-z0-9-]+\z/, message: "can only contain lowercase letters, numbers, and hyphens" }
  validates :post_id, presence: true
  validate :slug_not_purely_numeric

  private def slug_not_purely_numeric
    if slug.present? && slug.match?(/\A\d+\z/)
      errors.add(:slug, "cannot be purely numeric (would conflict with post IDs)")
    end
  end

  scope :primary, -> { where(primary: true) }

  # Find a post by any of its permaslugs
  def self.find_post_by_slug(slug)
    permaslug = find_by(slug: slug)
    permaslug&.post
  end

  # Generate a unique, valid slug from a title
  # Falls back to UUID if title produces invalid slug
  def self.generate_slug(title, force_unique: false)
    base_slug = title.to_s
      .parameterize
      .gsub(/_+/, "-")           # Replace underscores with hyphens
      .gsub(/-+/, "-")           # Collapse multiple hyphens
      .gsub(/\A-|-\z/, "")       # Remove leading/trailing hyphens

    # Fall back to UUID if slug is empty or invalid
    if base_slug.empty? || !base_slug.match?(/\A[a-z0-9-]+\z/)
      base_slug = "post-#{SecureRandom.uuid}"
    # Prefix purely numeric slugs to avoid conflict with post IDs
    elsif base_slug.match?(/\A\d+\z/)
      base_slug = "post-#{base_slug}"
    end

    # For drafts, always add random suffix to avoid race conditions
    if force_unique
      return "#{base_slug}-#{SecureRandom.hex(4)}"
    end

    slug = base_slug
    while exists?(slug: slug)
      slug = "#{base_slug}-#{SecureRandom.hex(4)}"
    end

    slug
  end

  # Create a new primary permaslug for a post, demoting any existing primary
  def self.create_primary_for_post!(post, slug)
    transaction do
      # Demote existing primary
      post.permaslugs.primary.update_all(primary: false)

      # Create or promote the new slug
      permaslug = post.permaslugs.find_or_initialize_by(slug: slug)
      permaslug.primary = true
      permaslug.save!
      permaslug
    end
  end
end
