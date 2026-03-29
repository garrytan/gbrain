class Publication < ApplicationRecord
  # == Data Documentation ==
  # External publication/outlet (e.g., SF Chronicle, Mission Local).
  #
  # == Status Lifecycle ==
  # See enum :status values
  #
  # == Key Columns ==
  # active: boolean (nullable).
  # article_count: integer (nullable).
  # article_link_selector: string (nullable).
  # author_selector: string (nullable).
  # content_selector: string (nullable).
  # crawl_delay_ms: integer (nullable).
  # crawl_notes: jsonb (nullable).
  # date_format: string (nullable).
  # date_selector: string (nullable).
  # last_analyzed_at: datetime (nullable).
  # last_crawled_at: datetime (nullable).
  # last_error: text (nullable).
  # name: string.
  # organization_id: integer (nullable).
  # pagination_pattern: string (nullable).
  # requires_js: boolean (nullable).
  # root_url: string.
  # slug: string.
  # source_type: string.
  # status: integer (nullable).
  # title_selector: string (nullable).
  # rss_url: string (nullable).
  # scraper_type: string (nullable).
  # max_articles_per_sync: integer (nullable).
  # outlet_mode: string (nullable).
  # affinity_score: integer (nullable).

  belongs_to :organization, optional: true
  has_many :content_sources, dependent: :nullify
  has_many :crawl_runs, dependent: :destroy
  has_many :article_analyses, dependent: :nullify
  has_one :publication_insight, dependent: :destroy

  enum :status, {
    idle: 0,
    analyzing: 1,
    crawling: 2,
    completed: 3,
    failed: 4
  }

  OUTLET_MODES = %w[news commentary dual].freeze

  validates :name, :slug, :root_url, :source_type, presence: true
  validates :slug, uniqueness: true
  validates :outlet_mode, inclusion: { in: OUTLET_MODES }

  before_validation :generate_slug, on: :create

  scope :active, -> { where(active: true) }

  # With Firecrawl, we're always ready to crawl if we have root_url
  def ready_to_crawl?
    root_url.present? && active?
  end

  # URL pattern for filtering discovered URLs (optional)
  # e.g., "/news/" for GrowSF to only include news articles
  def url_filter_pattern
    crawl_notes&.dig("url_filter") || article_link_selector
  end

  def current_crawl
    crawl_runs.running.order(created_at: :desc).first
  end

  # Extract the domain from root_url for URL ownership checks.
  # Returns nil if root_url is blank or unparseable.
  def domain
    return nil unless root_url.present?
    URI.parse(root_url).host&.sub(/\Awww\./, "")
  rescue URI::InvalidURIError
    nil
  end

  # Check if a URL belongs to this publication by domain match.
  def owns_url?(url)
    return false unless domain.present? && url.present?
    url_host = URI.parse(url).host&.sub(/\Awww\./, "")
    url_host&.end_with?(domain)
  rescue URI::InvalidURIError
    false
  end

  def to_s
    name
  end

  # Find the publication that owns a URL by domain match.
  # Narrows with SQL first, then Ruby-checks via owns_url?.
  def self.find_by_domain(url)
    uri = URI.parse(url)
    domain = uri.host&.sub(/\Awww\./, "")
    return nil unless domain.present?
    where("root_url LIKE ?", "%#{domain}%").find { |p| p.owns_url?(url) }
  rescue URI::InvalidURIError
    nil
  end

  def inherited_affinity_score
    affinity_score || organization&.gl_affinity_score || 0
  end

  private

  def generate_slug
    return if slug.present?
    self.slug = name.parameterize if name.present?
  end
end
