class Candidate < ApplicationRecord
  # == Data Documentation ==
  # Candidate in a race. Links Person to Race via Candidacy.
  #
  # == Key Columns ==
  # bio_summary: text (nullable).
  # campaign_url: string (nullable).
  # name: string (nullable).
  # party: string (nullable).
  # positions: jsonb (nullable).
  # race_id: integer.

  belongs_to :race
  has_one :election, through: :race

  validates :name, presence: true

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
    parts << "Bio: #{bio_summary}" if bio_summary.present?
    parts.join("\n")
  end
end
