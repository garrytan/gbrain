class Candidacy < ApplicationRecord
  belongs_to :race
  belongs_to :person
  has_one :election, through: :race
  has_one :office, through: :race

  validates :race_id, uniqueness: { scope: :person_id }

  # GL endorsement levels
  enum :gl_endorsement, {
    endorsed: 0,
    not_endorsed: 1,
    no_position: 2
  }, prefix: true

  scope :active, -> { where(withdrew: false) }
  scope :endorsed, -> { where(gl_endorsement: :endorsed) }
  scope :incumbents, -> { where(is_incumbent: true) }

  def to_s
    "#{person.name} for #{race}"
  end

  def endorsed?
    gl_endorsement_endorsed?
  end

  def vote_share
    return nil unless final_pct.present?
    "#{final_pct}%"
  end

  def won?
    race.results&.dig("winner_id") == id
  end
end
