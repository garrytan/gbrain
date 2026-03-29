class Candidacy < ApplicationRecord
  # == Data Documentation ==
  # Candidacy.
  #
  # == Key Columns ==
  # campaign_website: string (nullable).
  # endorsements: jsonb (nullable).
  # final_pct: decimal (nullable).
  # final_votes: integer (nullable).
  # first_round_pct: decimal (nullable).
  # first_round_votes: integer (nullable).
  # funding_raised_cents: integer (nullable).
  # funding_spent_cents: integer (nullable).
  # gl_endorsement: integer (nullable).
  # gl_reasoning: text (nullable).
  # is_incumbent: boolean (nullable).
  # is_write_in: boolean (nullable).
  # person_id: integer.
  # policy_positions: jsonb (nullable).
  # race_id: integer.
  # withdrew: boolean (nullable).
  # withdrew_date: date (nullable).
  # bio: text (nullable).
  # photo_url: string (nullable).
  # social_links: jsonb (nullable).
  # education: jsonb (nullable).
  # previous_offices: jsonb (nullable).
  # ballotpedia_url: string (nullable).
  # vote_smart_id: integer (nullable).
  # vote_smart_data: jsonb (nullable).
  # data_sources: jsonb (nullable).
  # bio_status: string (nullable).
  # enrichment_run_id: integer (nullable).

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
