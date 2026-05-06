class BallotMeasure < ApplicationRecord
  # == Data Documentation ==
  # Ballot proposition/measure within an election. Uses OCD ID for ballot matching.
  #
  # == Status Lifecycle ==
  # gathering_signatures | qualified | on_ballot | withdrawn | failed_to_qualify
  #
  # == Key Columns ==
  # election_id: integer.
  # fiscal_impact: text (nullable).
  # full_text_url: text (nullable).
  # identifier: string (nullable).
  # jurisdiction_id: integer (nullable).
  # measure_type: string (nullable).
  # no_pct: decimal (nullable).
  # no_votes: integer (nullable).
  # official_summary: text (nullable).
  # placed_by: string (nullable).
  # result: string (nullable).
  # sources: jsonb (nullable).
  # threshold: string (nullable).
  # title: string (nullable).
  # verified: boolean (nullable).
  # yes_pct: decimal (nullable).
  # yes_votes: integer (nullable).
  # status: string (nullable).
  # ballotpedia_url: text (nullable).
  # scope_key: string (nullable).
  # scope_value: string (nullable).
  # data_sources: jsonb (nullable).
  # ocd_id: string (nullable).
  # summary: text (nullable). AI-injected paragraph (manual import).
  # slug: string (nullable). Stable upsert key, unique within election.
  # endorsements: jsonb. [{org_id, org_name, position: "yes"|"no", source_url, note}]

  include MultiSourceEnrichable
  include Deduplicatable

  belongs_to :election
  belongs_to :jurisdiction, optional: true

  MEASURE_TYPES = %w[constitutional_amendment bond tax charter_amendment ordinance initiative referendum].freeze
  validates :measure_type, inclusion: { in: MEASURE_TYPES }, allow_nil: true

  STATUSES = %w[gathering_signatures qualified on_ballot withdrawn failed_to_qualify].freeze
  validates :status, inclusion: { in: STATUSES }, allow_nil: true

  PLACED_BY = %w[legislature initiative referendum supervisors].freeze
  validates :placed_by, inclusion: { in: PLACED_BY }, allow_nil: true

  RESULTS = %w[passed failed pending].freeze
  validates :result, inclusion: { in: RESULTS }, allow_nil: true

  validates :identifier, presence: true
  validates :title, presence: true
  validates :ocd_id, format: { with: /\Aocd-division\/country:us/ }, allow_nil: true

  scope :verified, -> { where(verified: true) }
  scope :pending_review, -> { where(verified: false) }
  scope :by_identifier, -> { order(:identifier) }
  scope :passed, -> { where(result: "passed") }
  scope :failed, -> { where(result: "failed") }
  scope :pending, -> { where(result: "pending") }

  # Returns measures relevant to a user's ballot.
  # Matching uses ocd_id when available, falls back to legacy scope_key/scope_value.
  # Measures with no scope (ocd_id=nil AND scope_key=nil) show to everyone.
  def self.for_user_ballot(election, user_or_context = nil)
    measures = election.ballot_measures.verified.by_identifier
    ocd_ids = extract_ocd_ids(user_or_context)

    if ocd_ids.present?
      unscoped = measures.where(ocd_id: nil, scope_key: nil)
      ocd_match = measures.where(ocd_id: ocd_ids)

      # Legacy fallback for measures that still use scope_key/scope_value
      legacy_districts = extract_legacy_districts(user_or_context)
      if legacy_districts.present?
        legacy_match = legacy_scope_match(measures.where(ocd_id: [nil, ""]), legacy_districts)
        legacy_match ? unscoped.or(ocd_match).or(legacy_match) : unscoped.or(ocd_match)
      else
        unscoped.or(ocd_match)
      end
    else
      legacy_districts = extract_legacy_districts(user_or_context)
      return measures unless legacy_districts.present?

      unscoped = measures.where(scope_key: nil)
      scoped = legacy_scope_match(measures, legacy_districts)
      scoped ? unscoped.or(scoped) : measures
    end
  end

  # Same derivation behavior as Race.extract_ocd_ids — when input has
  # districts but no saved ocd_ids, derive them from the districts hash
  # so legacy users still match measures by OCD ID.
  def self.extract_ocd_ids(input)
    case input
    when Array then input
    when Hash
      saved = input[:ocd_ids] || input["ocd_ids"]
      return saved if saved.present?
      OcdIdBuilder.from_cicero_districts(
        input[:districts] || input["districts"] || {},
        city:   input[:city]   || input["city"],
        state:  input[:state]  || input["state"],
        county: input[:county] || input["county"]
      )
    when ->(u) { u.respond_to?(:ocd_ids) }
      return input.ocd_ids if input.ocd_ids.present?
      OcdIdBuilder.from_cicero_districts(
        input.try(:districts) || {},
        city:   input.try(:city),
        state:  input.try(:state),
        county: input.try(:county)
      )
    else []
    end
  end

  def self.extract_legacy_districts(input)
    case input
    when Hash
      districts = input[:districts] || input
      districts.is_a?(Hash) ? districts.compact_blank : nil
    when ->(u) { u.respond_to?(:districts) }
      input.districts&.compact_blank
    else nil
    end
  end

  def self.legacy_scope_match(scope, districts)
    districts.filter_map { |key, value|
      next if value.blank?
      scope.where(scope_key: key, scope_value: value.to_s.upcase)
    }.reduce { |combined, q| combined.or(q) }
  end

  # ─── Deduplicatable ────────────────────────────────────────────

  def dedup_key
    normalized = DiscoveryNormalizer.normalize_measure_id(identifier) || identifier
    normalized.downcase.strip
  end

  def format_for_dedup(index)
    verified_label = verified ? "verified" : "pending"
    "  [#{index}] \"#{identifier}: #{title}\" (#{verified_label}, sources: #{data_sources&.keys&.join(', ') || 'none'})"
  end

  def merge_from!(other, reason:)
    ActiveRecord::Base.transaction do
      merge_data_sources_from!(other)
      backfill_from!(other, :official_summary, :summary, :ballotpedia_url)
      %i[yes_votes no_votes yes_pct no_pct].each do |field|
        send("#{field}=", other.send(field)) if other.send(field).present? && send(field).blank?
      end
      save!

      other.reload.destroy!
    end
  end

  def display_identifier
    identifier == title ? nil : identifier
  end

  def to_s
    display_identifier ? "#{identifier}: #{title}" : title
  end

  def summary_for_chat
    parts = [to_s]
    parts << summary if summary.present?
    yes_orgs = endorsement_orgs_for("yes")
    no_orgs  = endorsement_orgs_for("no")
    parts << "YES: #{yes_orgs.join(", ")}" if yes_orgs.any?
    parts << "NO: #{no_orgs.join(", ")}" if no_orgs.any?
    parts.join("\n")
  end

  def endorsement_orgs_for(position)
    entries = endorsements.is_a?(Array) ? endorsements : []
    entries.select { |e| e["position"] == position }.map { |e| e["org_name"] }.compact
  end
end
