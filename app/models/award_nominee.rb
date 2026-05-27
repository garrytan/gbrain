class AwardNominee < ApplicationRecord
  # == Data Documentation ==
  # A nominee in an AwardCategory. Photos come from two sources, in order:
  #   1. Active Storage attachment (admin-uploaded, takes precedence)
  #   2. photo_source_url (external URL captured from the original
  #      prototype data, e.g. unavatar.io/twitter/handle)
  # If neither is present, the view falls back to an initials placeholder.

  belongs_to :award_category
  has_one :award, through: :award_category
  has_many :award_votes, dependent: :destroy
  has_one_attached :photo

  validates :slug, presence: true, uniqueness: { scope: :award_category_id }
  validates :name, presence: true
  validates :position, presence: true, numericality: { only_integer: true }

  scope :ordered, -> { order(:position) }

  def photo_url
    return Rails.application.routes.url_helpers.rails_storage_proxy_url(photo, only_path: true) if photo.attached?
    photo_source_url.presence
  end

  def initials
    name.split(/[\s\/\-]+/).reject(&:blank?).first(2).map { |w| w[0] }.join.upcase
  end

  def vote_count
    award_votes.count
  end
end
