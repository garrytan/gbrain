class Incumbent < ApplicationRecord
  # == Data Documentation ==
  # Incumbent.
  #
  # == Status Lifecycle ==
  # active | resigned | recalled | term_ended
  #
  # == Key Columns ==
  # appointed: boolean (nullable).
  # departure_reason: text (nullable).
  # district_id: integer (nullable).
  # office_id: integer.
  # person_id: integer.
  # status: string (nullable).
  # term_end: date (nullable).
  # term_start: date (nullable).

  belongs_to :office
  belongs_to :district, optional: true
  belongs_to :person

  STATUSES = %w[active resigned recalled term_ended].freeze
  validates :status, inclusion: { in: STATUSES }, allow_nil: true

  scope :active, -> { where(status: "active") }
  scope :current, -> { active.where("term_end >= ? OR term_end IS NULL", Date.current) }
  scope :past, -> { where("term_end < ?", Date.current) }

  def to_s
    district_str = district ? " (#{district})" : ""
    "#{person.name} - #{office}#{district_str}"
  end

  def active?
    status == "active"
  end

  def term_remaining
    return nil unless term_end
    (term_end - Date.current).to_i
  end
end
