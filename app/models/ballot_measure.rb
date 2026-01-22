class BallotMeasure < ApplicationRecord
  belongs_to :election

  enum :gl_position, { no_position: 0, yes: 1, no: 2 }, prefix: true

  validates :identifier, presence: true
  validates :title, presence: true

  scope :by_identifier, -> { order(:identifier) }

  def to_s
    "#{identifier}: #{title}"
  end

  def summary_for_chat
    parts = ["#{identifier}: #{title}"]
    parts << "Garry's List Position: #{gl_position_label}"
    parts << "Reasoning: #{gl_reasoning}" if gl_reasoning.present?
    parts << "Plain English: #{plain_english_summary}" if plain_english_summary.present?
    parts.join("\n")
  end

  def gl_position_label
    case gl_position
    when "yes" then "YES"
    when "no" then "NO"
    else "No Position"
    end
  end
end
