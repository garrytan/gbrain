class BlockedAccount < ApplicationRecord
  HYDRATION_STATUSES = %w[pending hydrated suspended not_found].freeze

  validates :x_user_id, presence: true, uniqueness: true
  validates :hydration_status, inclusion: { in: HYDRATION_STATUSES }

  scope :pending, -> { where(hydration_status: "pending") }
  scope :hydrated, -> { where(hydration_status: "hydrated") }
  scope :suspended, -> { where(hydration_status: "suspended") }
  scope :not_found, -> { where(hydration_status: "not_found") }
  scope :blocked_by_garrytan, -> { where(blocked_by_garrytan: true) }

  def normalized_display_name
    display_name&.strip&.downcase
  end

  def hydrated?
    hydration_status == "hydrated"
  end
end
