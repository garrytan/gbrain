class Race < ApplicationRecord
  belongs_to :election
  belongs_to :office, optional: true
  belongs_to :district, optional: true
  belongs_to :primary_race, class_name: "Race", optional: true
  has_one :general_race, class_name: "Race", foreign_key: :primary_race_id

  has_many :candidates, dependent: :destroy
  has_many :candidacies, dependent: :destroy
  has_many :people, through: :candidacies

  validates :name, presence: true
  validates :jurisdiction, presence: true

  STATUSES = %w[filing_open upcoming counting completed certified canceled].freeze
  validates :status, inclusion: { in: STATUSES }, allow_nil: true

  scope :for_district, ->(type, number) { where(district_type: type, district_number: number) }
  scope :by_status, ->(status) { where(status: status) }
  scope :upcoming, -> { where(status: %w[filing_open upcoming]) }
  scope :completed, -> { where(status: %w[completed certified]) }

  def endorsed_candidate
    candidacies.find_by(gl_endorsement: :endorsed)
  end

  # Returns races relevant to a user's ballot for a given election.
  # Includes all citywide races + district-specific races matching user's districts.
  # If user has no districts or is nil, returns all races.
  def self.for_user_ballot(election, user = nil)
    races = election.races.includes(:office, :district, candidacies: :person)

    user_districts = user&.districts&.compact_blank
    if user_districts.present?
      # Build OR query for each district type the user belongs to
      district_ids = user_districts
        .map { |type, code| District.where(district_type: type, code: code.to_s) }
        .reduce { |combined, scope| combined.or(scope) }
        .pluck(:id)

      races.where(district_id: [nil] + district_ids)
    else
      races
    end
  end

  def to_s
    if district_number.present?
      "#{name} - District #{district_number}"
    else
      name
    end
  end
end
