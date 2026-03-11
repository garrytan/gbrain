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

  RACE_TYPES = %w[general primary special runoff recall].freeze
  validates :race_type, inclusion: { in: RACE_TYPES }, allow_nil: true

  scope :verified, -> { where(verified: true) }
  scope :pending_review, -> { where(verified: false) }
  scope :for_district, ->(type, number) { where(district_type: type, district_number: number) }
  scope :by_status, ->(status) { where(status: status) }
  scope :upcoming, -> { where(status: %w[filing_open upcoming]) }
  scope :completed, -> { where(status: %w[completed certified]) }

  def endorsed_candidate
    candidacies.find_by(gl_endorsement: :endorsed)
  end

  # Cicero/SetAddressTool stores keys like "sf_supervisor", "ca_assembly"
  # District model uses plain types: "supervisor", "assembly"
  DISTRICT_KEY_MAP = {
    "sf_supervisor" => "supervisor",
    "local" => "supervisor",
    "ca_assembly" => "assembly",
    "ca_senate" => "senate",
    "us_congress" => "congressional",
    "school_board" => "school_board",
    "dccc" => "dccc",
    "bart" => "bart",
    "supervisor" => "supervisor",
    "assembly" => "assembly",
    "senate" => "senate",
    "congressional" => "congressional",
  }.freeze

  # Returns races relevant to a user's ballot for a given election.
  # Includes all citywide races + district-specific races matching user's districts.
  # Accepts a User (reads .districts) or a Hash of districts directly.
  # If user has no districts or is nil, returns all races.
  def self.for_user_ballot(election, user_or_districts = nil)
    races = election.races.verified.includes(:office, :district, candidacies: :person)

    user_districts = case user_or_districts
    when Hash then user_or_districts.compact_blank
    when ->(u) { u.respond_to?(:districts) }
      user_or_districts.districts&.compact_blank
    else nil
    end

    if user_districts.present?
      # Normalize Cicero-style keys to District model types
      normalized = user_districts.filter_map { |key, code|
        district_type = DISTRICT_KEY_MAP[key]
        [district_type, code.to_s] if district_type
      }

      if normalized.any?
        # Match citywide races (no district_type) + races matching user's districts.
        # Uses district_type/district_number columns on Race directly, since
        # District FK records may not exist for all races.
        citywide = races.where(district_type: [nil, "", "citywide"])
        district_match = normalized
          .map { |type, code| races.where(district_type: type, district_number: code.to_i) }
          .reduce { |combined, scope| combined.or(scope) }

        citywide.or(district_match)
      else
        races
      end
    else
      races
    end
  end

  def to_s
    if district_number.present? && !name.to_s.match?(/district\s/i)
      "#{name} - District #{district_number}"
    else
      name
    end
  end
end
