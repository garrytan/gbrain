class Award < ApplicationRecord
  # == Data Documentation ==
  # An annual Garry's List Civic Impact Awards ballot. Approved members vote
  # once per category; admins manage nominees and see tallies.
  #
  # == Key Columns ==
  # year: integer (unique). e.g. 2026.
  # name: string. Display name, e.g. "Civic Impact Awards 2026".
  # tagline: string (nullable).
  # opens_at / closes_at: datetime. Voting window. Members can only submit
  #   between these times. Admins bypass.

  has_many :award_categories, -> { order(:position) }, dependent: :destroy
  has_many :award_nominees, through: :award_categories
  has_many :award_votes, through: :award_categories

  validates :year, presence: true, uniqueness: true
  validates :name, presence: true
  validates :opens_at, :closes_at, presence: true

  scope :current, -> { order(year: :desc) }

  def voting_open?(at: Time.current)
    at >= opens_at && at <= closes_at
  end

  def votable_by?(user)
    user.present? && (user.member? || user.admin?) && voting_open?
  end

  def votes_for(user)
    AwardVote.where(user_id: user.id, award_category_id: award_category_ids)
  end

  def complete_ballot?(user)
    votes_for(user).count == award_categories.count
  end

  # 5-digit non-identifying display number derived from user + award.
  def ballot_number_for(user)
    secret = Rails.application.secret_key_base
    digest = Digest::SHA256.hexdigest("#{secret}-ballot-#{user.id}-#{id}")
    (digest[0, 6].to_i(16) % 100_000).to_s.rjust(5, "0")
  end
end
