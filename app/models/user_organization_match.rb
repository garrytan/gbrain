class UserOrganizationMatch < ApplicationRecord
  # == Data Documentation ==
  # UserOrganizationMatch.
  #
  # == Status Lifecycle ==
  # suggested | interested | dismissed | joined
  #
  # == Key Columns ==
  # match_reasoning: text (nullable).
  # match_score: decimal (nullable).
  # matching_issues: jsonb (nullable).
  # organization_id: integer.
  # status: string (nullable).
  # user_id: integer.

  belongs_to :user
  belongs_to :organization

  STATUSES = %w[suggested interested dismissed joined].freeze

  validates :status, inclusion: { in: STATUSES }
  validates :user_id, uniqueness: { scope: :organization_id }

  scope :by_score, -> { order(match_score: :desc) }
  scope :suggested, -> { where(status: "suggested") }
  scope :interested, -> { where(status: "interested") }
  scope :dismissed, -> { where(status: "dismissed") }
  scope :joined, -> { where(status: "joined") }
  scope :not_dismissed, -> { where.not(status: "dismissed") }

  def mark_interested!
    update!(status: "interested")
  end

  def mark_dismissed!
    update!(status: "dismissed")
  end

  def mark_joined!
    update!(status: "joined")
  end

  def to_recommendation_hash
    {
      organization: organization.to_recommendation_hash,
      match_score: match_score&.to_f&.round(2),
      match_reasoning: match_reasoning,
      matching_issues: matching_issues,
      status: status
    }
  end
end
