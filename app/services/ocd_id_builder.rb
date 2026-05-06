# Deterministic builder for OCD (Open Civic Data) division IDs.
# Maps jurisdiction_code + district_type + district_number to standardized OCD ID strings.
#
# OCD IDs are used to match races/measures to users' ballots.
# Users have an ocd_ids text[] array populated from Cicero; matching is:
#   Race.where(ocd_id: user.ocd_ids)
#
# Place and county slugs are loaded from data/ca_ocd_divisions.csv (from
# github.com/opencivicdata/ocd-division-ids) — the authoritative source for
# all California local government OCD IDs.
class OcdIdBuilder
  PREFIX = "ocd-division/country:us".freeze
  STATE_BASE = "#{PREFIX}/state:ca".freeze

  # District type suffixes in OCD IDs. Used by dedup to strip district-specific
  # portions and compare jurisdiction bases, and to identify district-level races.
  DISTRICT_SUFFIX_PATTERN = /(?:sldl|sldu|cd|council_district|district):\d+/.freeze

  # Load valid place and county slugs from the OCD divisions CSV.
  # These are the authoritative California city/county identifiers.
  # Read the OCD CSV once, extract both places and counties in a single pass
  _csv_lines = begin
    path = Rails.root.join("data/ca_ocd_divisions.csv")
    path.exist? ? File.readlines(path) : []
  end

  CA_PLACES = _csv_lines.filter_map { |l| l.match(%r{/place:([^/]+)})&.captures&.first }.uniq.freeze
  CA_COUNTIES = _csv_lines.filter_map { |l| l.match(%r{/county:([^/]+)})&.captures&.first }.uniq.freeze

  # Jurisdiction code → OCD base path.
  # Built dynamically: "ca_sf" → place:san_francisco, "ca_la" → place:los_angeles, etc.
  def self.jurisdiction_base(code)
    return nil if code.blank?
    return "#{PREFIX}/state:ca" if code == "ca"
    return nil if code == "us"

    # Strip "ca_" prefix to get the slug
    slug = code.sub(/\Aca_/, "")
    return nil if slug.blank?

    # Check abbreviation expansions first
    if (expanded = SLUG_EXPANSIONS[slug])
      type = CA_PLACES.include?(expanded) || EXTRA_CA_PLACES.include?(expanded) ? "place" : "county"
      return "#{PREFIX}/state:ca/#{type}:#{expanded}"
    end

    # Check places first (cities), then counties, then extra places
    if CA_PLACES.include?(slug) || EXTRA_CA_PLACES.include?(slug)
      "#{PREFIX}/state:ca/place:#{slug}"
    elsif CA_COUNTIES.include?(slug)
      "#{PREFIX}/state:ca/county:#{slug}"
    else
      # Try common abbreviation expansions
      expanded = SLUG_EXPANSIONS[slug]
      if expanded
        place_or_county = CA_PLACES.include?(expanded) ? "place" : "county"
        "#{PREFIX}/state:ca/#{place_or_county}:#{expanded}"
      else
        Rails.logger.warn("[OcdIdBuilder] Unknown jurisdiction slug: #{slug} (code: #{code})")
        nil
      end
    end
  end

  # Common abbreviations used in jurisdiction codes → full OCD slugs
  # Common abbreviations AND cities not in the OCD CSV (smaller cities
  # without formally subdivided council districts)
  SLUG_EXPANSIONS = {
    "sf" => "san_francisco", "oak" => "oakland", "la" => "los_angeles",
    "sj" => "san_jose", "lb" => "long_beach", "smc" => "san_mateo",
    "cc" => "contra_costa", "sc" => "santa_clara"
  }.freeze

  # Cities not in the OCD CSV that we still need to recognize in URLs.
  # These get treated as place: divisions even without council district entries.
  # Cities not in the OCD CSV that we still need to recognize in URLs.
  # EXCLUDES san_mateo and santa_clara — those are counties that share
  # names with cities, and including them here would misclassify county
  # races (Board of Supervisors) as city races.
  EXTRA_CA_PLACES = %w[
    richmond glendale burbank torrance pomona culver_city west_hollywood
    inglewood palo_alto mountain_view sunnyvale hayward
    san_francisco fremont daly_city redwood_city santa_monica
  ].freeze

  # Build OCD ID for a race.
  #
  # KEEP IN SYNC with app/javascript/controllers/add_race_controller.js#computeOcdId
  # — the admin "+ Add Race" form recomputes the OCD ID client-side for live preview.
  # Adding a district_type case here without mirroring it in JS will silently show
  # the wrong OCD ID in the preview.
  #
  # @param jurisdiction_code [String] e.g. "ca_sf", "ca", "us", "ca_la"
  # @param district_type [String, nil] e.g. "supervisor", "assembly", "citywide"
  # @param district_number [Integer, nil] district number
  # @return [String, nil] OCD ID string, or nil if unmappable/national
  def self.for_race(jurisdiction_code:, district_type:, district_number: nil)
    return nil if jurisdiction_code.blank?

    dt = district_type.to_s.downcase.strip
    num = district_number&.to_i
    base = jurisdiction_base(jurisdiction_code)

    case dt
    when "assembly"
      num ? "#{STATE_BASE}/sldl:#{num}" : base
    when "senate"
      num ? "#{STATE_BASE}/sldu:#{num}" : base
    when "congressional"
      num ? "#{STATE_BASE}/cd:#{num}" : base
    when "supervisor"
      # Supervisor districts are county-level: county:{name}/council_district:{N}
      county_base = resolve_county_base(jurisdiction_code)
      num && county_base ? "#{county_base}/council_district:#{num}" : base
    when "council"
      # City council districts: place:{name}/council_district:{N}
      num && base ? "#{base}/council_district:#{num}" : base
    when "bart"
      num ? "#{PREFIX}/state:ca/special_district:bart/district:#{num}" : nil
    when "school_board"
      # SF school board has a specific OCD ID
      if jurisdiction_code == "ca_sf" && num
        "#{PREFIX}/state:ca/school_district:san_francisco_unified/district:#{num}"
      else
        base
      end
    when "dccc"
      nil
    when "citywide", ""
      base
    else
      base
    end
  end

  # Resolve the county-level OCD base for supervisor districts.
  # "ca_sf" → "ocd-division/country:us/state:ca/county:san_francisco"
  def self.resolve_county_base(jurisdiction_code)
    slug = jurisdiction_code.sub(/\Aca_/, "")
    expanded = SLUG_EXPANSIONS[slug] || slug

    if CA_COUNTIES.include?(expanded)
      "#{PREFIX}/state:ca/county:#{expanded}"
    else
      # Some places are also counties (SF is both a city and county)
      "#{PREFIX}/state:ca/county:#{expanded}" if CA_PLACES.include?(expanded)
    end
  end
  private_class_method :resolve_county_base

  # Build OCD ID for a Race record, mapping its jurisdiction string + district_type/number.
  def self.for_race_record(race)
    dt = race.district_type.to_s.downcase
    num = race.district_number

    # Race-specific overrides
    case dt
    when "school_board"
      return "#{PREFIX}/state:ca/place:san_francisco/school_district:sfusd" if race.jurisdiction&.downcase == "san francisco"
    when "dccc"
      return "#{PREFIX}/state:ca/place:san_francisco/party:democratic/committee:dccc"
    end

    code = jurisdiction_code_from_race(race)
    return for_race(jurisdiction_code: code, district_type: dt, district_number: num) if code

    nil
  end

  # Map Race.jurisdiction display name to jurisdiction_code.
  def self.jurisdiction_code_from_race(race)
    name = race.jurisdiction&.downcase&.strip
    return nil if name.blank?

    case name
    when "california" then "ca"
    when "united states" then "us"
    else
      # Try to find a matching place or county slug
      # Strip " county" suffix so "san mateo county" → "san_mateo" matches CA_COUNTIES
      slug = name.sub(/\s+county\z/, "").gsub(/\s+/, "_")
      if CA_PLACES.include?(slug)
        "ca_#{slug}"
      elsif CA_COUNTIES.include?(slug)
        "ca_#{slug}"
      else
        # Try abbreviation lookup
        SLUG_EXPANSIONS.each do |abbr, expanded|
          return "ca_#{abbr}" if expanded == slug
        end
        nil
      end
    end
  end
  private_class_method :jurisdiction_code_from_race

  # Derive a human-readable jurisdiction name from an OCD ID.
  def self.jurisdiction_name_from_ocd_id(ocd_id)
    return nil if ocd_id.blank?

    if (m = ocd_id.match(%r{/county:(\w+)}))
      name = m[1].gsub("_", " ").titleize
      has_subdivision = ocd_id.match?(%r{/county:\w+/\w+:})
      has_subdivision ? name : "#{name} County"
    elsif (m = ocd_id.match(%r{/place:(\w+)}))
      m[1].gsub("_", " ").titleize
    elsif ocd_id.match?(%r{/state:ca})
      "California"
    end
  end

  # Build OCD ID for a race from an OCD base path directly (no lossy code translation).
  # Use this when the caller already knows the OCD division (e.g. from URL derivation).
  # nil district_type is treated as citywide (returns the base path unchanged).
  def self.for_race_with_base(ocd_id_base:, district_type:, district_number: nil)
    return nil if ocd_id_base.blank?
    return ocd_id_base if district_type.nil?

    dt = district_type.to_s.downcase.strip
    num = district_number&.to_i

    case dt
    when "assembly"
      num ? "#{STATE_BASE}/sldl:#{num}" : ocd_id_base
    when "senate"
      num ? "#{STATE_BASE}/sldu:#{num}" : ocd_id_base
    when "congressional"
      num ? "#{STATE_BASE}/cd:#{num}" : ocd_id_base
    when "supervisor"
      # Supervisor districts are county-level per OCD CSV.
      # SF is a consolidated city-county: supervisors use county:san_francisco form
      # even when the URL-derived base is place:san_francisco. This keeps OCD IDs
      # consistent with the authoritative OCD divisions CSV and prior verified records.
      county_base = if ocd_id_base.match?(%r{/county:})
        ocd_id_base
      elsif ocd_id_base.match?(%r{/place:san_francisco\z})
        ocd_id_base.sub("/place:san_francisco", "/county:san_francisco")
      end
      num && county_base ? "#{county_base}/council_district:#{num}" : ocd_id_base
    when "council"
      num && ocd_id_base ? "#{ocd_id_base}/council_district:#{num}" : ocd_id_base
    when "bart"
      num ? "#{PREFIX}/state:ca/special_district:bart/district:#{num}" : nil
    when "school_board"
      ocd_id_base
    when "dccc"
      nil
    when "citywide", ""
      ocd_id_base
    else
      ocd_id_base
    end
  end

  # Reverse map an OCD base path to a jurisdiction code (for backward compat).
  # "ocd-division/country:us/state:ca/county:san_mateo" → "ca_san_mateo"
  # "ocd-division/country:us/state:ca/place:oakland" → "ca_oakland"
  SLUG_EXPANSIONS_REVERSED = SLUG_EXPANSIONS.invert.freeze

  def self.code_from_ocd_base(ocd_id_base)
    return nil if ocd_id_base.blank?
    return "us" if ocd_id_base == "#{PREFIX}"
    return "ca" if ocd_id_base == "#{PREFIX}/state:ca"

    # Strip district suffixes (cd:12, sldl:15, sldu:3, council_district:4, etc.)
    # so we can match the jurisdiction-level place/county segment
    base = ocd_id_base.sub(%r{/(cd|sldl|sldu|council_district|district|school_district|party|special_district):\w+(/.*)?$}, "")

    # Match state:ca with any CA-level path as "ca"
    return "ca" if base == "#{PREFIX}/state:ca"

    if (m = base.match(%r{/state:ca/(?:place|county):(\w+)\z}))
      slug = m[1]
      # Always prefix with "ca_" for consistency. Map known expansions
      # (san_francisco → sf, oakland → oak) to their abbreviated form.
      abbrev = SLUG_EXPANSIONS_REVERSED[slug]
      abbrev ? "ca_#{abbrev}" : "ca_#{slug}"
    end
  end

  # Build OCD ID for a ballot measure (jurisdiction-level only, no district).
  def self.for_ballot_measure(jurisdiction_code:)
    jurisdiction_base(jurisdiction_code)
  end

  # Build OCD ID for a ballot measure from legacy scope_key/scope_value fields.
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
  #
  # Emits the full OCD hierarchy a voter belongs to so the ballot matcher
  # picks up races at every level — country, state, county, place, and
  # district. Without the parent levels a user with sf_supervisor=8 would
  # only match council_district:8 races and miss SF citywide / CA statewide
  # / national races.
  def self.from_cicero_districts(districts, city: nil, state: nil, county: nil)
    districts ||= {}

    state_code = normalize_state_code(state, districts)
    # Without a resolvable state we have no anchor for any OCD ID.
    return [] unless state_code
    # If we have neither districts nor any geographic context, nothing to emit.
    return [] if districts.blank? && city.blank? && county.blank?

    ocd_ids = []

    # Always include country and state — every voter is in them.
    ocd_ids << PREFIX
    ocd_ids << "#{PREFIX}/state:#{state_code}"

    # Place + county from city/county strings (CA only — other states
    # would need their own slug lists in data/<state>_ocd_divisions.csv).
    city_slug   = slugify(city)
    county_slug = slugify(county.to_s.sub(/\s+county\z/i, ""))

    place_ocd  = nil
    county_ocd = nil
    if state_code == "ca"
      if city_slug && (CA_PLACES.include?(city_slug) || EXTRA_CA_PLACES.include?(city_slug))
        place_ocd = "#{PREFIX}/state:ca/place:#{city_slug}"
        ocd_ids << place_ocd
      end
      if county_slug && CA_COUNTIES.include?(county_slug)
        county_ocd = "#{PREFIX}/state:ca/county:#{county_slug}"
        ocd_ids << county_ocd
      end
      # SF is a consolidated city-county. If the user only has city set,
      # also emit the county-level OCD so they match SF county races.
      if city_slug == "san_francisco" && county_ocd.nil?
        county_ocd = "#{PREFIX}/state:ca/county:san_francisco"
        ocd_ids << county_ocd
      end
    end

    # District-level OCD IDs. Accept both Cicero-style keys (us_congress,
    # ca_assembly, sf_supervisor) and the bare keys saved on legacy User
    # records (assembly, senate, congressional, supervisor).
    districts.each do |key, value|
      next if value.blank?

      case key
      when "us_congress", "congressional"
        ocd_ids << "#{PREFIX}/state:#{state_code}/cd:#{value}"
      when /\A(.+)_assembly\z/, "assembly"
        ocd_ids << "#{PREFIX}/state:#{state_code}/sldl:#{value}"
      when /\A(.+)_senate\z/, "senate"
        ocd_ids << "#{PREFIX}/state:#{state_code}/sldu:#{value}"
      when "local_exec"
        place_slug = slugify(value)
        ocd_ids << "#{PREFIX}/state:#{state_code}/place:#{place_slug}" if place_slug
      when "sf_supervisor", "supervisor", "local"
        if county_ocd
          ocd_ids << "#{county_ocd}/council_district:#{value}"
        elsif city_slug == "san_francisco"
          ocd_ids << "#{PREFIX}/state:ca/county:san_francisco/council_district:#{value}"
        end
      end
    end

    ocd_ids.uniq
  end

  def self.slugify(str)
    return nil if str.blank?
    str.to_s.downcase.strip.gsub(/\s+/, "_")
  end

  def self.normalize_state_code(state, districts = {})
    state_code = state&.downcase&.gsub(/\s+/, "_")
    state_code = STATE_ABBREVIATIONS[state_code] || state_code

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
