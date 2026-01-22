class Race < ApplicationRecord
  belongs_to :election
  belongs_to :gl_endorsed_candidate, class_name: "Candidate", optional: true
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
    gl_endorsed_candidate || candidates.find_by(gl_endorsement: :endorsed)
  end

  def to_s
    if district_number.present?
      "#{name} - District #{district_number}"
    else
      name
    end
  end
end
