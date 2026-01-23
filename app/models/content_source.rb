class ContentSource < ApplicationRecord
  belongs_to :publication, optional: true
  has_many :content_chunks, dependent: :destroy
  has_one_attached :archived_screenshot

  validates :source_url, presence: true, uniqueness: true
  validates :source_type, presence: true

  enum :source_type, {
    blog_post: "blog_post",
    substack: "substack",
    tweet: "tweet",
    growsf: "growsf",
    cayimby: "cayimby"
  }

  scope :embedded, -> { where.not(last_embedded_at: nil) }
  scope :needs_embedding, -> { where(last_embedded_at: nil) }
  scope :by_type, ->(type) { where(source_type: type) }

  def to_s
    title || source_url
  end

  def embedded?
    last_embedded_at.present?
  end

  def needs_refresh?
    return true if last_fetched_at.nil?
    last_fetched_at < 1.week.ago
  end
end
