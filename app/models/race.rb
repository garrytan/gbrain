class Race < ApplicationRecord
  # == Data Documentation ==
  # Political race within an election. Uses OCD ID for ballot matching.
  #
  # == Status Lifecycle ==
  # filing_open | upcoming | counting | completed | certified | canceled
  #
  # == Key Columns ==
  # district_id: integer (nullable).
  # district_number: integer (nullable).
  # district_type: string (nullable).
  # election_id: integer.
  # jurisdiction: string (nullable).
  # name: string (nullable).
  # office_id: integer (nullable).
  # primary_race_id: integer (nullable).
  # results: jsonb (nullable).
  # sources: jsonb (nullable).
  # status: string (nullable).
  # total_votes: integer (nullable).
  # verified: boolean (nullable).
  # race_type: string (nullable).
  # ballotpedia_url: string (nullable).
  # data_sources: jsonb (nullable).
  # ocd_id: string (nullable).
  # ai_briefing: jsonb (nullable).
  #   {summary: "race overview", org_positions: [{org_name, org_id, position, candidate_name}], generated_at: "ISO8601"}

  include MultiSourceEnrichable
  include Deduplicatable

  belongs_to :election
  belongs_to :office, optional: true
  belongs_to :district, optional: true
  belongs_to :primary_race, class_name: "Race", optional: true
  has_one :general_race, class_name: "Race", foreign_key: :primary_race_id

  has_many :candidates, dependent: :destroy
  has_many :candidacies, dependent: :destroy
  has_many :people, through: :candidacies

  validates :name, presence: true
  validates :jurisdiction, presence: true
  validates :ocd_id, format: { with: /\Aocd-division\/country:us/ }, allow_nil: true

  STATUSES = %w[filing_open upcoming counting completed certified canceled].freeze
  validates :status, inclusion: { in: STATUSES }, allow_nil: true

  RACE_TYPES = %w[general primary special runoff recall].freeze
  validates :race_type, inclusion: { in: RACE_TYPES }, allow_nil: true

  # Presets used by the admin "+ Add Race" form. Each preset hardcodes the
  # OCD scope (state / county / city) and district_type so admins never have
  # to think about OCD IDs — they pick a kind, a location (if needed), and
  # a district number (if needed). Covers every district_type currently in
  # use across pending + verified races.
  #
  # Fields per preset:
  #   key                   — stable form value
  #   label                 — admin-facing dropdown label
  #   group                 — dropdown optgroup
  #   scope                 — :state | :county | :city
  #   district_type         — passed to OcdIdBuilder.for_race
  #   needs_district        — show district number input
  #   default_office_title  — prefill for the office title field
  #   office_title_editable — admin can override the default (statewide / county / city offices)
  RACE_PRESETS = [
    { key: "ca_assembly",    label: "CA State Assembly",                        group: "California (statewide)", scope: :state,  district_type: "assembly",     needs_district: true,  default_office_title: "State Assembly",            office_title_editable: false },
    { key: "ca_senate",      label: "CA State Senate",                          group: "California (statewide)", scope: :state,  district_type: "senate",       needs_district: true,  default_office_title: "California State Senate",   office_title_editable: false },
    { key: "us_house",       label: "US House of Representatives",              group: "California (statewide)", scope: :state,  district_type: "congressional", needs_district: true,  default_office_title: "US House of Representatives", office_title_editable: false },
    { key: "ca_statewide",   label: "CA Statewide office (Governor, AG, …)",    group: "California (statewide)", scope: :state,  district_type: "citywide",     needs_district: false, default_office_title: "",                          office_title_editable: true  },
    { key: "county_supervisor", label: "County Board of Supervisors",           group: "County",                 scope: :county, district_type: "supervisor",   needs_district: true,  default_office_title: "Board of Supervisors",      office_title_editable: false },
    { key: "county_office",  label: "County office (Assessor, Court, Clerk, …)", group: "County",                 scope: :county, district_type: "citywide",     needs_district: false, default_office_title: "",                          office_title_editable: true  },
    # City Council races: race-side district_type is "council" (drives OCD ID), but the
    # Office row stays "citywide" because Office::DISTRICT_TYPES doesn't include "council".
    { key: "city_council",   label: "City Council district",                    group: "City",                   scope: :city,   district_type: "council",      office_district_type: "citywide", needs_district: true,  default_office_title: "City Council",              office_title_editable: false },
    { key: "city_office",    label: "City office (Mayor, City Attorney, …)",    group: "City",                   scope: :city,   district_type: "citywide",     needs_district: false, default_office_title: "",                          office_title_editable: true  },
    # School Board preset removed — only SF Unified has a clean school_district OCD; for
    # other districts use "City office" / "County office" with title "School Board" until
    # full school-district selection is wired up.
    { key: "bart",           label: "BART Board of Directors",                  group: "Regional",               scope: :state,  district_type: "bart",         needs_district: true,  default_office_title: "BART Board of Directors",   office_title_editable: false },
  ].freeze

  RACE_PRESETS_BY_KEY = RACE_PRESETS.index_by { |p| p[:key] }.freeze

  scope :verified, -> { where(verified: true) }
  scope :pending_review, -> { where(verified: false) }
  scope :for_district, ->(type, number) { where(district_type: type, district_number: number) }
  scope :by_status, ->(status) { where(status: status) }
  scope :upcoming, -> { where(status: %w[filing_open upcoming]) }
  scope :completed, -> { where(status: %w[completed certified]) }

  # Legacy mapping for backward compat (used when races lack ocd_id)
  DISTRICT_KEY_MAP = {
    "sf_supervisor" => "supervisor",
    "local" => "supervisor",
    "ca_assembly" => "assembly",
    "ca_senate" => "senate",
    "us_congress" => "congressional",
    "school_board" => "school_board",
    "dccc" => "dccc",
    "bart" => "bart",
    "supervisor" => "supervisor",
    "assembly" => "assembly",
    "senate" => "senate",
    "congressional" => "congressional",
  }.freeze

  # Returns races relevant to a user's ballot for a given election.
  # Matching uses ocd_id when available, falls back to legacy district_type/district_number.
  #
  # Accepts:
  #   - A User (reads .ocd_ids and .districts)
  #   - A Hash with :ocd_ids array and/or legacy district keys
  #   - An Array of OCD ID strings
  #   - nil (returns all races)
  def self.for_user_ballot(election, user_or_context = nil)
    races = election.races.verified.includes(:office, :district, candidacies: :person)
    ocd_ids = extract_ocd_ids(user_or_context)

    if ocd_ids.present?
      # Primary path: match races by OCD ID
      ocd_match = races.where(ocd_id: ocd_ids)

      # Legacy fallback for races that don't have an ocd_id yet
      # Includes citywide races (no district_type) + district-matched races
      no_ocd = races.where(ocd_id: [nil, ""])
      citywide_legacy = no_ocd.where(district_type: [nil, "", "citywide"])
      legacy_districts = extract_legacy_districts(user_or_context)
      if legacy_districts.present?
        district_legacy = legacy_district_match(no_ocd, legacy_districts)
        legacy = district_legacy ? citywide_legacy.or(district_legacy) : citywide_legacy
      else
        legacy = citywide_legacy
      end
      ocd_match.or(legacy)
    else
      # No OCD IDs — try pure legacy matching
      legacy_districts = extract_legacy_districts(user_or_context)
      if legacy_districts.present?
        citywide = races.where(district_type: [nil, "", "citywide"])
        district_match = legacy_district_match(races, legacy_districts)
        district_match ? citywide.or(district_match) : races
      else
        races
      end
    end
  end

  # Extract OCD IDs from various input types. When the input has districts
  # but no populated ocd_ids array (the common case for users saved before
  # the ocd_ids column was wired up), derive the OCD hierarchy on the fly.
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

  # Extract legacy districts hash from various input types
  def self.extract_legacy_districts(input)
    case input
    when Hash
      # Could be a geocode result hash with :districts key, or a raw districts hash
      districts = input[:districts] || input
      districts.is_a?(Hash) ? districts.compact_blank : nil
    when ->(u) { u.respond_to?(:districts) }
      input.districts&.compact_blank
    else nil
    end
  end

  # Legacy matching using district_type/district_number columns
  def self.legacy_district_match(scope, districts)
    normalized = districts.filter_map { |key, code|
      district_type = DISTRICT_KEY_MAP[key]
      [district_type, code.to_s] if district_type
    }

    return nil unless normalized.any?

    normalized
      .map { |type, code| scope.where(district_type: type, district_number: code.to_i) }
      .reduce { |combined, q| combined.or(q) }
  end

  STATE_NAMES = { "ca" => "California" }.freeze
  PLACE_NAMES = { "san_francisco" => "San Francisco", "oakland" => "Oakland" }.freeze

  # Group label derived from OCD ID — used for admin UI grouping
  def state_group
    if ocd_id.present? && ocd_id.match?(/state:/)
      state_code = ocd_id.match(/state:(\w+)/)[1]
      STATE_NAMES[state_code] || state_code.upcase
    elsif ocd_id.blank?
      jurisdiction.presence || "Other"
    else
      "United States"
    end
  end

  # Sub-group label for city/place level, nil if no place or county in OCD ID
  def place_group
    if ocd_id.present? && (m = ocd_id.match(/(?:place|county):(\w+)/))
      PLACE_NAMES[m[1]] || m[1].titleize
    end
  end

  # ─── Deduplicatable ────────────────────────────────────────────

  def dedup_key
    title = DiscoveryNormalizer.normalize_office_title(office&.title || name)
    # Include jurisdiction base from OCD ID so "BOS D2 SF" != "BOS D2 Riverside".
    # Falls back to the Office's OCD ID for legacy races that don't have their own.
    jurisdiction_key = if ocd_id.present?
      ocd_id.sub(%r{/#{OcdIdBuilder::DISTRICT_SUFFIX_PATTERN}$}, "")
    else
      office&.ocd_id
    end
    [title[:office_title]&.downcase&.strip, title[:district_number] || district_number, jurisdiction_key]
  end

  def format_for_dedup(index)
    verified_label = verified ? "verified" : "pending"
    sources = data_sources&.keys&.join(", ") || "none"
    "  [#{index}] \"#{self}\" (office: #{office&.title || 'n/a'}, district: #{district_number || 'n/a'}, #{verified_label}, sources: #{sources}, candidates: #{candidacies.size})"
  end

  def merge_from!(other, reason:)
    ActiveRecord::Base.transaction do
      if !verified || other.verified
        # Safe to transfer: both verified, both unverified, or
        # we're unverified absorbing a verified race's candidates.
        other.candidacies.each do |candidacy|
          if Candidacy.exists?(race_id: id, person_id: candidacy.person_id)
            candidacy.destroy!
          else
            candidacy.update!(race_id: id)
          end
        end
      else
        # Verified absorbing unverified: destroy the unverified candidacies
        # rather than promoting them to the verified race.
        Rails.logger.warn("[Race#merge_from!] Dropping unverified candidacies: #{other} → #{self}")
        other.candidacies.destroy_all
      end

      merge_data_sources_from!(other)
      backfill_from!(other, :ballotpedia_url, :ocd_id)
      save!

      other.reload.destroy!
    end
  end

  def to_s
    if district_number.present? && !name.to_s.match?(/district\s/i)
      "#{name} - District #{district_number}"
    else
      name
    end
  end
end
