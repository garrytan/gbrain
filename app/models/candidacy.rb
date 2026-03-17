class Candidacy < ApplicationRecord
  belongs_to :race
  belongs_to :person
  belongs_to :enrichment_run, optional: true
  has_one :election, through: :race
  has_one :office, through: :race

  validates :race_id, uniqueness: { scope: :person_id }

  # Bio is visible to voters if:
  # - bio_status is nil (legacy pre-reviewer data)
  # - bio_status is "approved" (reviewed and approved)
  def bio_visible?
    bio.present? && (bio_status.nil? || bio_status == "approved")
  end

  def approve_bio!(enrichment_run)
    return if bio_status == "approved"
    update!(bio_status: "approved")
    EnrichmentRun.increment_counter(:approved_count, enrichment_run.id)
  end

  # GL endorsement levels
  enum :gl_endorsement, {
    endorsed: 0,
    not_endorsed: 1,
    no_position: 2
  }, prefix: true

  scope :active, -> { where(withdrew: false) }
  scope :endorsed, -> { where(gl_endorsement: :endorsed) }
  scope :incumbents, -> { where(is_incumbent: true) }
  scope :needing_enrichment, -> {
    joins(:race).where(races: { verified: true })
                .where("candidacies.bio IS NULL OR candidacies.bio = ''")
  }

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
