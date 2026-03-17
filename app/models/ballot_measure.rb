class BallotMeasure < ApplicationRecord
  include MultiSourceEnrichable
  include Deduplicatable

  belongs_to :election
  belongs_to :jurisdiction, optional: true

  enum :gl_position, { no_position: 0, yes: 1, no: 2 }, prefix: true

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

  def self.extract_ocd_ids(input)
    case input
    when Array then input
    when Hash then input[:ocd_ids] || []
    when ->(u) { u.respond_to?(:ocd_ids) }
      input.ocd_ids || []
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
      backfill_from!(other, :official_summary, :plain_english_summary, :ballotpedia_url)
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
