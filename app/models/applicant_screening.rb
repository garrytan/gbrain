class ApplicantScreening < ApplicationRecord
  belongs_to :user

  STATUSES = %w[pending scraping scoring completed failed].freeze

  validates :screening_status, inclusion: { in: STATUSES }
  validates :user_id, uniqueness: true
  validates :affinity_score, numericality: { in: -100..100 }, allow_nil: true

  scope :pending, -> { where(screening_status: "pending") }
  scope :completed, -> { where(screening_status: "completed") }
  scope :failed, -> { where(screening_status: "failed") }
  scope :in_progress, -> { where(screening_status: %w[scraping scoring]) }

  def completed?() = screening_status == "completed"
  def failed?() = screening_status == "failed"
  def pending?() = screening_status == "pending"
  def in_progress?() = %w[scraping scoring].include?(screening_status)

  def recommendation
    return nil unless affinity_score
    if affinity_score >= 30
      "approve"
    elsif affinity_score >= 0
      "flag_for_review"
    else
      "decline"
    end
  end

  def recommendation_color
    case recommendation
    when "approve" then "green"
    when "flag_for_review" then "yellow"
    when "decline" then "red"
    end
  end
end
