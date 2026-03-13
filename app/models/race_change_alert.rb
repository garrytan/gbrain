class RaceChangeAlert < ApplicationRecord
  CHANGE_TYPES = %w[withdrawal new_entry].freeze
  STATUSES = %w[pending approved dismissed].freeze
  CONFIDENCE_LEVELS = %w[high medium low].freeze

  belongs_to :election
  belongs_to :race
  belongs_to :candidacy, optional: true
  belongs_to :person, optional: true

  validates :change_type, presence: true, inclusion: { in: CHANGE_TYPES }
  validates :status, inclusion: { in: STATUSES }
  validates :person_name, presence: true

  scope :pending, -> { where(status: "pending") }
  scope :resolved, -> { where(status: %w[approved dismissed]) }

  def withdrawal?
    change_type == "withdrawal"
  end

  def new_entry?
    change_type == "new_entry"
  end
end
