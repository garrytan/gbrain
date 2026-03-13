# Deterministic builder for OCD (Open Civic Data) division IDs.
# Maps jurisdiction_code + district_type + district_number to standardized OCD ID strings.
#
# OCD IDs are used to match races/measures to users' ballots.
# Users have an ocd_ids text[] array populated from Cicero; matching is:
#   Race.where(ocd_id: user.ocd_ids)
#
# Mapping:
#   jurisdiction_base(code)                         district_suffix(type, number)
#   ┌──────────────────────────────────────┐       ┌──────────────────────────────┐
#   │ "ca"     → .../state:ca             │       │ "assembly" + N  → sldl:N     │
#   │ "ca_sf"  → .../state:ca/place:sf    │       │ "senate" + N    → sldu:N     │
#   │ "ca_oak" → .../state:ca/place:oak   │       │ "congressional" → cd:N       │
#   │ "us"     → nil (shows to all)       │       │ "supervisor" + N→ county:.../N│
#   └──────────────────────────────────────┘       │ "bart" + N     → special_...  │
#                                                   │ "school_board"  → school_... │
#                                                   │ "citywide"/nil  → (no suffix)│
#                                                   │ "dccc"          → nil        │
#                                                   └──────────────────────────────┘
class OcdIdBuilder
  PREFIX = "ocd-division/country:us".freeze

  # Jurisdiction code → OCD base path (used for ballot measures and citywide races)
  JURISDICTION_MAP = {
    "ca" => "#{PREFIX}/state:ca",
    "ca_sf" => "#{PREFIX}/state:ca/place:san_francisco",
    "ca_oak" => "#{PREFIX}/state:ca/place:oakland",
    "us" => nil
  }.freeze

  # State-level base for district suffixes (assembly, senate, congressional)
  STATE_BASE = "#{PREFIX}/state:ca".freeze

  # Build OCD ID for a race.
  #
  # @param jurisdiction_code [String] e.g. "ca_sf", "ca", "us"
  # @param district_type [String, nil] e.g. "supervisor", "assembly", "citywide"
  # @param district_number [Integer, nil] district number
  # @return [String, nil] OCD ID string, or nil if unmappable/national
  def self.for_race(jurisdiction_code:, district_type:, district_number: nil)
    return nil if jurisdiction_code.blank?

    dt = district_type.to_s.downcase.strip
    num = district_number&.to_i

    case dt
    when "assembly"
      num ? "#{STATE_BASE}/sldl:#{num}" : JURISDICTION_MAP[jurisdiction_code]
    when "senate"
      num ? "#{STATE_BASE}/sldu:#{num}" : JURISDICTION_MAP[jurisdiction_code]
    when "congressional"
      num ? "#{STATE_BASE}/cd:#{num}" : JURISDICTION_MAP[jurisdiction_code]
    when "supervisor"
      num ? "#{PREFIX}/state:ca/county:san_francisco/council_district:#{num}" : JURISDICTION_MAP[jurisdiction_code]
    when "bart"
      num ? "#{PREFIX}/state:ca/special_district:bart/district:#{num}" : nil
    when "school_board"
      num ? "#{PREFIX}/state:ca/school_district:san_francisco_unified/district:#{num}" : nil
    when "dccc"
      nil
    when "citywide", ""
      JURISDICTION_MAP[jurisdiction_code]
    else
      # Unknown district type — fall back to jurisdiction base
      Rails.logger.warn("[OcdIdBuilder] Unknown district_type=#{dt} for jurisdiction=#{jurisdiction_code}")
      JURISDICTION_MAP[jurisdiction_code]
    end
  end

  # Build OCD ID for a ballot measure (jurisdiction-level only, no district).
  #
  # @param jurisdiction_code [String] e.g. "ca", "ca_sf"
  # @return [String, nil] OCD ID string, or nil for national measures
  def self.for_ballot_measure(jurisdiction_code:)
    JURISDICTION_MAP[jurisdiction_code]
  end
end
