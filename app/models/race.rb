class Race < ApplicationRecord
  belongs_to :election
  belongs_to :gl_endorsed_candidate, class_name: "Candidate", optional: true
  has_many :candidates, dependent: :destroy

  validates :name, presence: true
  validates :jurisdiction, presence: true

  scope :for_district, ->(type, number) { where(district_type: type, district_number: number) }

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
