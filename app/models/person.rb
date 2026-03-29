class Person < ApplicationRecord
  # == Data Documentation ==
  # Real person (politician, official). Can have multiple Candidacies across elections.
  #
  # == Key Columns ==
  # bio: text (nullable).
  # name: string.
  # party: string (nullable).
  # photo_url: string (nullable).
  # previous_offices: jsonb (nullable).
  # slug: string.
  # social_links: jsonb (nullable).
  # website: string (nullable).
  # vote_smart_id: integer (nullable).
  # interest_group_ratings: jsonb (nullable).
  # ballotpedia_url: string (nullable).
  # data_sources: jsonb (nullable).

  include MultiSourceEnrichable
  include Deduplicatable

  has_many :candidacies, dependent: :destroy
  has_many :races, through: :candidacies
  has_many :incumbencies, class_name: "Incumbent", dependent: :destroy

  has_many :meeting_participants, dependent: :destroy
  has_many :meetings, through: :meeting_participants
  has_many :meeting_events, dependent: :nullify
  has_many :meeting_vote_tallies, dependent: :destroy

  validates :name, presence: true
  validates :slug, presence: true, uniqueness: true

  before_validation :generate_slug, on: :create

  PARTIES = %w[democrat republican independent green libertarian no_party_preference].freeze

  scope :with_endorsements, -> { joins(:candidacies).where.not(candidacies: { gl_endorsement: nil }) }

  def to_s
    name
  end

  def current_office
    incumbencies.where(status: "active").first
  end

  def endorsed_candidacies
    candidacies.where(gl_endorsement: :endorsed)
  end

  # ─── Deduplicatable ────────────────────────────────────────────

  def dedup_key
    normalized = DiscoveryNormalizer.normalize_candidate_name(name)
    normalized[:normalized_name]&.downcase&.strip || name.downcase.strip
  end

  def format_for_dedup(index)
    races_str = candidacies.map { |c| c.race.to_s }.join(", ")
    "  [#{index}] \"#{name}\" (party: #{party || 'n/a'}, races: #{races_str}, sources: #{data_sources&.keys&.join(', ') || 'none'})"
  end

  def merge_from!(other, reason:)
    ActiveRecord::Base.transaction do
      other.candidacies.each do |candidacy|
        if Candidacy.exists?(race_id: candidacy.race_id, person_id: id)
          candidacy.destroy!
        else
          candidacy.update!(person_id: id)
        end
      end

      other.incumbencies.update_all(person_id: id) if other.respond_to?(:incumbencies)

      merge_data_sources_from!(other)
      backfill_from!(other, :ballotpedia_url, :vote_smart_id)
      save!

      other.reload.destroy!
    end
  end

  # Meeting attendance rate: fraction of meetings where present was marked true
  def meeting_attendance_rate
    total = meeting_participants.count
    return nil if total.zero?
    present = meeting_participants.where(present: true).count
    present.to_f / total
  end

  private

  def generate_slug
    return if slug.present?
    base_slug = name.parameterize
    self.slug = base_slug
    counter = 1
    while Person.exists?(slug: slug)
      self.slug = "#{base_slug}-#{counter}"
      counter += 1
    end
  end
end
