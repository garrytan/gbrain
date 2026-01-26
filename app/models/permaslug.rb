class Permaslug < ApplicationRecord
  belongs_to :post

  validates :slug, presence: true, uniqueness: true,
            format: { with: /\A[a-z0-9-]+\z/, message: "can only contain lowercase letters, numbers, and hyphens" }
  validates :post_id, presence: true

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
