class Candidate < ApplicationRecord
  belongs_to :race
  has_one :election, through: :race

  enum :gl_endorsement, { no_position: 0, endorsed: 1, not_endorsed: 2 }, prefix: true

  validates :name, presence: true

  scope :endorsed, -> { where(gl_endorsement: :endorsed) }
  scope :by_name, -> { order(:name) }

  def position_on(issue)
    positions&.dig(issue.to_s)
  end

  def to_s
    "#{name} (#{party || 'No party'})"
  end

  def summary_for_chat
    parts = ["#{name}"]
    parts << "Party: #{party}" if party.present?
    parts << "Garry's List: #{gl_endorsement.humanize}"
    parts << "Reasoning: #{endorsement_reasoning}" if endorsement_reasoning.present?
    parts << "Bio: #{bio_summary}" if bio_summary.present?
    parts.join("\n")
  end
end
