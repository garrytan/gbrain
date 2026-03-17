# Shared normalization for election discovery source adapters.
# Canonical forms for office titles, candidate names, measure IDs,
# and jurisdiction codes so that dedup/matching works across sources.
#
# Usage:
#   DiscoveryNormalizer.normalize_office_title("California State Assembly, District 19")
#   # => { office_title: "State Assembly", district_number: 19 }
module DiscoveryNormalizer
  extend self

  # --- Office titles -----------------------------------------------------------

  # Maps raw office strings to { office_title:, district_number: }.
  # Strips state/city prefixes and extracts district numbers.
  def normalize_office_title(raw)
    return { office_title: nil, district_number: nil } if raw.blank?

    title = raw.strip

    # Strip leading state / city qualifiers
    title = title.sub(/\A(?:California|CA)\s+/i, "")
    title = title.sub(/\A(?:San\s+Francisco|Los\s+Angeles|Sacramento|San\s+Diego|Oakland|San\s+Jose)\s+/i, "")

    # "Governor of California" -> "Governor"
    title = title.sub(/\s+of\s+California\z/i, "")

    district_number = nil

    # "State Assembly, District 19" or "Board of Supervisors District 2"
    if title =~ /[,\s]+District\s+(\d+)\s*\z/i
      district_number = $1.to_i
      title = title.sub(/[,\s]+District\s+\d+\s*\z/i, "").strip
    end

    # "U.S. House of Representatives CA-12"
    if title =~ /\s+[A-Z]{2}-(\d+)\s*\z/
      district_number = $1.to_i
      title = title.sub(/\s+[A-Z]{2}-\d+\s*\z/, "").strip
    end

    { office_title: title.presence, district_number: district_number }
  end

  # --- Candidate names ---------------------------------------------------------

  # Returns { full_name:, normalized_name: }.
  # normalized_name strips middle initials (single letter + optional period)
  # for dedup matching; full_name preserves the original.
  def normalize_candidate_name(raw)
    return { full_name: nil, normalized_name: nil } if raw.blank?

    full = raw.strip.gsub(/\s+/, " ")

    parts = full.split(" ")
    # Drop middle initials: single letter or single letter followed by period
    filtered = parts.reject.with_index do |part, idx|
      idx > 0 && idx < parts.size - 1 && part.match?(/\A[A-Za-z]\.?\z/)
    end

    normalized = filtered.join(" ")

    { full_name: full, normalized_name: normalized }
  end

  # --- Measure identifiers -----------------------------------------------------

  # Normalizes "Proposition A" -> "Prop A", leaves "Measure AA" as-is.
  def normalize_measure_id(raw)
    return nil if raw.blank?

    id = raw.strip
    id = id.sub(/\AProposition\s+/i, "Prop ")
    id
  end

  # --- Jurisdiction codes ------------------------------------------------------

  CITY_ABBREVIATIONS = {
    "San Francisco" => "sf",
    "Los Angeles" => "la",
    "Sacramento" => "sac",
    "San Diego" => "sd",
    "Oakland" => "oak",
    "San Jose" => "sj",
    "Fresno" => "fre",
    "Long Beach" => "lb"
  }.freeze

  # ("CA", "San Francisco") -> "ca_sf"
  # ("CA", nil)              -> "ca"
  def infer_jurisdiction_code(state, city = nil)
    return nil if state.blank?

    code = state.downcase.strip

    if city.present?
      city_abbr = CITY_ABBREVIATIONS[city] || city.downcase.gsub(/\s+/, "")
      code = "#{code}_#{city_abbr}"
    end

    code
  end
end
