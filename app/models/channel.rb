class Channel < ApplicationRecord
  has_many :content_classifications, dependent: :destroy
  has_many :content_sources, through: :content_classifications
  has_many :post_classifications, dependent: :destroy
  has_many :posts, through: :post_classifications
  has_neighbors :embedding

  CHANNEL_TYPES = %w[issue race proposition politician].freeze

  validates :channel_type, presence: true, inclusion: { in: CHANNEL_TYPES }
  validates :name, presence: true, uniqueness: true
  validates :display_name, presence: true

  scope :active, -> { where(is_active: true) }
  scope :ordered, -> { order(position: :asc, display_name: :asc) }
  scope :issues, -> { where(channel_type: "issue") }
  scope :races, -> { where(channel_type: "race") }
  scope :propositions, -> { where(channel_type: "proposition") }
  scope :politicians, -> { where(channel_type: "politician") }

  def self.match_by_keywords(text)
    return [] if text.blank?
    normalized = text.downcase
    active.select { |ch| ch.keywords.any? { |kw| normalized.include?(kw.downcase) } }
  end

  def issue?
    channel_type == "issue"
  end

  def race?
    channel_type == "race"
  end

  def proposition?
    channel_type == "proposition"
  end

  def politician?
    channel_type == "politician"
  end
end
