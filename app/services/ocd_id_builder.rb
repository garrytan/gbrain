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

  # Build OCD ID for a Race record, mapping its jurisdiction string + district_type/number.
  # Handles the mismatch between Race.jurisdiction (e.g. "San Francisco") and
  # the jurisdiction_code format used by for_race (e.g. "ca_sf").
  #
  # @param race [Race] a Race record
  # @return [String, nil] OCD ID string, or nil if unmappable
  def self.for_race_record(race)
    dt = race.district_type.to_s.downcase
    num = race.district_number

    # District-level races can be mapped directly without jurisdiction_code
    case dt
    when "supervisor"
      return "#{PREFIX}/state:ca/county:san_francisco/council_district:#{num}" if num
    when "assembly"
      return "#{STATE_BASE}/sldl:#{num}" if num
    when "senate"
      return "#{STATE_BASE}/sldu:#{num}" if num
    when "congressional"
      return "#{STATE_BASE}/cd:#{num}" if num
    when "bart"
      return "#{PREFIX}/state:ca/special_district:bart/district:#{num}" if num
    when "school_board"
      return "#{PREFIX}/state:ca/place:san_francisco/school_district:sfusd" if race.jurisdiction&.downcase == "san francisco"
    when "dccc"
      return "#{PREFIX}/state:ca/place:san_francisco/party:democratic/committee:dccc"
    end

    # Citywide/nil — map from jurisdiction string
    case race.jurisdiction&.downcase
    when "san francisco"
      "#{PREFIX}/state:ca/place:san_francisco"
    when "california"
      "#{STATE_BASE}"
    end
  end

  # Build OCD ID for a ballot measure (jurisdiction-level only, no district).
  #
  # @param jurisdiction_code [String] e.g. "ca", "ca_sf"
  # @return [String, nil] OCD ID string, or nil for national measures
  def self.for_ballot_measure(jurisdiction_code:)
    JURISDICTION_MAP[jurisdiction_code]
  end

  # Build OCD ID for a ballot measure from legacy scope_key/scope_value fields.
  #
  # @param scope_key [String, nil] e.g. "state_exec", "local_exec", "national_exec"
  # @param scope_value [String, nil] e.g. "California", "San Francisco"
  # @return [String, nil] OCD ID string, or nil if unmappable
  def self.from_scope(scope_key:, scope_value: nil)
    return nil if scope_key.blank?

    case scope_key
    when "state_exec"
      state = scope_value.present? ? normalize_state_code(scope_value) : nil
      state ? "#{PREFIX}/state:#{state}" : nil
    when "local_exec"
      place = scope_value&.downcase&.gsub(/\s+/, "_")
      place ? "#{PREFIX}/state:ca/place:#{place}" : nil
    when "national_exec"
      PREFIX
    end
  end

  # Convert legacy Cicero-style district hash to OCD IDs.
  # Used for backfilling users who have districts from the old Cicero API format.
  #
  # @param districts [Hash] e.g. { "us_congress" => "11", "ca_assembly" => "17" }
  # @param city [String, nil] user's city
  # @param state [String, nil] user's state (full name or abbreviation)
  # @return [Array<String>] array of OCD ID strings
  def self.from_cicero_districts(districts, city: nil, state: nil)
    return [] if districts.blank?

    state_code = normalize_state_code(state, districts)
    return [] unless state_code

    ocd_ids = []
    districts.each do |key, value|
      next if value.blank?

      case key
      when "us_congress"
        ocd_ids << "#{PREFIX}/state:#{state_code}/cd:#{value}"
      when "us_senate", "state_exec"
        ocd_ids << "#{PREFIX}/state:#{state_code}"
      when /^(.+)_assembly$/
        ocd_ids << "#{PREFIX}/state:#{state_code}/sldl:#{value}"
      when /^(.+)_senate$/
        ocd_ids << "#{PREFIX}/state:#{state_code}/sldu:#{value}"
      when "national_exec"
        ocd_ids << PREFIX
      when "local_exec"
        place = value.to_s.downcase.gsub(/\s+/, "_")
        ocd_ids << "#{PREFIX}/state:#{state_code}/place:#{place}"
      when "sf_supervisor", "local"
        city_name = city&.downcase&.gsub(/\s+/, "_")
        if city_name == "san_francisco"
          ocd_ids << "#{PREFIX}/state:ca/county:san_francisco/council_district:#{value}"
        end
      end
    end

    ocd_ids.uniq
  end

  # Normalize a state name/abbreviation to a 2-letter code.
  #
  # @param state [String, nil] full state name or abbreviation
  # @param districts [Hash] district hash (used as fallback to extract state from keys)
  # @return [String, nil] 2-letter state code or nil
  def self.normalize_state_code(state, districts = {})
    state_code = state&.downcase&.gsub(/\s+/, "_")
    state_code = STATE_ABBREVIATIONS[state_code] || state_code

    # Fallback: extract state code from district keys like "pr_senate" or "ny_assembly"
    if state_code.nil? || state_code.length > 2
      district_prefix = districts.keys.find { |k| k.match?(/^[a-z]{2}_(senate|assembly)$/) }
      state_code = district_prefix[0..1] if district_prefix
    end
    state_code = state_code[0..1] if state_code && state_code.length > 2

    state_code
  end

  STATE_ABBREVIATIONS = {
    "california" => "ca", "texas" => "tx", "new_york" => "ny",
    "florida" => "fl", "illinois" => "il", "pennsylvania" => "pa",
    "ohio" => "oh", "georgia" => "ga", "michigan" => "mi",
    "washington" => "wa", "oregon" => "or", "colorado" => "co",
    "virginia" => "va", "maryland" => "md", "massachusetts" => "ma",
    "new_jersey" => "nj", "connecticut" => "ct", "arizona" => "az",
    "north_carolina" => "nc", "south_carolina" => "sc",
    "new_hampshire" => "nh", "new_mexico" => "nm",
    "rhode_island" => "ri", "west_virginia" => "wv",
    "north_dakota" => "nd", "south_dakota" => "sd",
    "minnesota" => "mn", "wisconsin" => "wi", "iowa" => "ia",
    "missouri" => "mo", "indiana" => "in", "tennessee" => "tn",
    "kentucky" => "ky", "alabama" => "al", "mississippi" => "ms",
    "louisiana" => "la", "arkansas" => "ar", "oklahoma" => "ok",
    "kansas" => "ks", "nebraska" => "ne", "utah" => "ut",
    "nevada" => "nv", "idaho" => "id", "montana" => "mt",
    "wyoming" => "wy", "hawaii" => "hi", "alaska" => "ak",
    "maine" => "me", "vermont" => "vt", "delaware" => "de",
    "district_of_columbia" => "dc",
    "puerto_rico" => "pr", "guam" => "gu", "bayamón" => "pr",
    "virgin_islands" => "vi", "american_samoa" => "as"
  }.freeze
end
