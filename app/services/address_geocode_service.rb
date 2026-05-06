class AddressGeocodeService
  include VerboseLogging

  # Bump when the result schema or any downstream OCD/district derivation
  # changes, so cached results don't serve stale shapes.
  CACHE_VERSION = 2
  CACHE_TTL     = 30.days

  # Returns: { lat:, lng:, address_1:, city:, state:, country:, county:,
  #            districts:, primary_district_type:, primary_district_code:, source: }
  # Returns nil if geocoding fails entirely.
  def self.geocode(address_string)
    new.geocode(address_string)
  end

  def geocode(address_string)
    return nil if address_string.blank?

    cache_key = "address_geocode:v#{CACHE_VERSION}:#{normalize_for_cache(address_string)}"
    cached = Rails.cache.read(cache_key)
    if cached
      log "[AddressGeocodeService].geocode - cache hit for #{address_string.inspect}"
      return cached
    end

    result = geocode_uncached(address_string)
    Rails.cache.write(cache_key, result, expires_in: CACHE_TTL) if result
    result
  end

  private

  def normalize_for_cache(address_string)
    address_string.to_s.downcase.strip.gsub(/\s+/, " ")
  end

  def geocode_uncached(address_string)
    log "[AddressGeocodeService].geocode - input: #{address_string.inspect}"

    # Try Google Maps geocoding first (most reliable)
    result = lookup_via_google_maps(address_string)

    # Fall back to Cicero API (comprehensive geocoding + district lookup for US)
    unless result
      log "[AddressGeocodeService].geocode - Google Maps failed, trying Cicero"
      result = lookup_via_cicero(address_string)
    end

    # Fall back to legacy method for SF addresses if Cicero fails
    unless result
      log "[AddressGeocodeService].geocode - Cicero failed, trying legacy method"
      result = lookup_via_legacy(address_string)
    end

    # Fall back to basic geocoding for non-US or unrecognized addresses
    unless result
      log "[AddressGeocodeService].geocode - trying Nominatim for possibly non-US address"
      result = lookup_via_basic_geocoding(address_string)
    end

    if result
      log "[AddressGeocodeService].geocode - success via #{result[:source]}"
    else
      log "[AddressGeocodeService].geocode - all methods failed"
    end

    result
  rescue => e
    Rails.logger.error("AddressGeocodeService error: #{e.message}\n#{e.backtrace.first(3).join("\n")}")
    Sentry.capture_exception(e) if defined?(Sentry)
    nil
  end

  private

  # Primary lookup via Google Maps Geocoding API - most reliable
  def lookup_via_google_maps(address)
    api_key = Rails.application.credentials.dig(:google, :maps_api_key)
    return nil unless api_key.present?

    coords = geocode_via_google_maps(address, api_key)
    return nil unless coords

    # Now look up districts using the coordinates
    district_result = lookup_districts_for_coords(coords[:lat], coords[:lng])

    # Determine if US address
    is_us = coords[:country_code] == "US"

    # Determine primary district
    primary = determine_primary_district(district_result[:districts], city: coords[:city], county: coords[:county])

    {
      lat: coords[:lat],
      lng: coords[:lng],
      address_1: coords[:address_1],
      city: coords[:city],
      state: coords[:state],
      country: coords[:country_code] || "US",
      county: coords[:county],
      districts: district_result[:districts],
      ocd_ids: district_result[:ocd_ids],
      primary_district_type: primary[:type],
      primary_district_code: primary[:code],
      source: "google_maps",
      is_international: !is_us
    }
  rescue => e
    Rails.logger.warn("AddressGeocodeService: Google Maps error: #{e.message}")
    nil
  end

  def geocode_via_google_maps(address, api_key)
    normalized = normalize_address(address)

    uri = URI("https://maps.googleapis.com/maps/api/geocode/json")
    uri.query = URI.encode_www_form(
      address: normalized,
      key: api_key
    )

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 5
    http.read_timeout = 10

    request = Net::HTTP::Get.new(uri)
    response = http.request(request)
    data = JSON.parse(response.body)

    if data["status"] != "OK" || data["results"].empty?
      Rails.logger.warn("AddressGeocodeService: Google Maps status: #{data['status']}")
      return nil
    end

    result = data["results"].first
    location = result["geometry"]["location"]
    location_type = result.dig("geometry", "location_type")

    # Reject city-level or region-level results (gibberish input gets APPROXIMATE)
    if location_type == "APPROXIMATE"
      Rails.logger.warn("AddressGeocodeService: Google Maps result too imprecise (#{location_type})")
      return nil
    end

    components = result["address_components"]

    get_component = ->(type) {
      comp = components.find { |c| c["types"].include?(type) }
      comp&.dig("long_name")
    }
    get_component_short = ->(type) {
      comp = components.find { |c| c["types"].include?(type) }
      comp&.dig("short_name")
    }

    street_number = get_component.call("street_number")
    route = get_component.call("route")
    address_1 = [street_number, route].compact.join(" ")
    address_1 = nil if address_1.blank?

    {
      lat: location["lat"],
      lng: location["lng"],
      address_1: address_1,
      city: get_component.call("locality") || get_component.call("sublocality"),
      state: get_component.call("administrative_area_level_1"),
      county: get_component.call("administrative_area_level_2"),
      country_code: get_component_short.call("country")
    }
  end

  # Look up districts for coordinates using Cicero or local GIS
  # Returns: { districts: Hash, ocd_ids: Array<String> }
  def lookup_districts_for_coords(lat, lng)
    districts = {}
    ocd_ids = []

    # Try Cicero first for comprehensive district lookup
    begin
      service = CiceroDistrictService.new
      cicero_result = service.lookup_coordinates(lat: lat, lng: lng)
      if cicero_result
        districts = cicero_result[:districts]
        ocd_ids = cicero_result[:ocd_ids] || []
      end
    rescue => e
      Rails.logger.warn("AddressGeocodeService: Cicero coord lookup failed: #{e.message}")
    end

    # Fall back to local GIS if Cicero didn't return districts
    if districts.empty?
      if in_san_francisco?(lat, lng)
        sf_result = SfDistrictGis.lookup(lat, lng)
        districts["sf_supervisor"] = sf_result[:district].to_s if sf_result
      end

      local_districts = DistrictLookupService.lookup_all(lat: lat, lng: lng)
      districts.merge!(local_districts.stringify_keys.compact) if local_districts
    end

    # Supplement with PostGIS for districts Cicero doesn't cover (e.g. BART)
    supplement_ocd_ids_from_postgis(ocd_ids, lat, lng)

    { districts: districts, ocd_ids: ocd_ids }
  end

  # Add OCD IDs from local PostGIS boundary data for district types
  # that Cicero doesn't return (e.g. BART, school boards)
  def supplement_ocd_ids_from_postgis(ocd_ids, lat, lng)
    District.where(district_type: %w[bart school_board]).containing_point(lat, lng).each do |d|
      ocd_id = d.ocd_id.presence ||
        "ocd-division/country:us/state:ca/special_district:#{d.district_type}/district:#{d.code}"
      ocd_ids << ocd_id unless ocd_ids.include?(ocd_id)
    end
  rescue => e
    Rails.logger.warn("AddressGeocodeService: PostGIS supplement failed: #{e.message}")
  end

  def determine_primary_district(districts, city:, county:)
    return { type: nil, code: nil } if districts.blank?

    if city&.downcase&.include?("san francisco") && districts["sf_supervisor"]
      { type: "sf_supervisor", code: districts["sf_supervisor"] }
    elsif city&.downcase&.include?("oakland") && districts["oakland_city_council"]
      { type: "oakland_city_council", code: districts["oakland_city_council"] }
    elsif districts["us_congress"]
      { type: "us_congress", code: districts["us_congress"] }
    else
      type = districts.keys.first
      { type: type, code: districts[type] }
    end
  end

  # Lookup via Cicero API - geocodes and returns all districts
  def lookup_via_cicero(address)
    service = CiceroDistrictService.new
    result = service.lookup_address(address)

    return nil unless result && result[:districts].present?

    parsed = parse_address_parts(address)

    primary = service.determine_primary_district(
      result[:districts],
      city: parsed[:city],
      county: result[:county]
    )

    {
      lat: result[:lat],
      lng: result[:lng],
      address_1: parsed[:street],
      city: parsed[:city],
      state: parsed[:state],
      country: "US",
      county: result[:county],
      districts: result[:districts],
      ocd_ids: result[:ocd_ids] || [],
      primary_district_type: primary[:type],
      primary_district_code: primary[:code],
      credit_balance: result[:credit_balance],
      source: "cicero"
    }
  rescue CiceroDistrictService::CiceroError => e
    Rails.logger.warn("AddressGeocodeService: Cicero API error: #{e.message}")
    nil
  end

  # Fallback lookup using Nominatim geocoding + local GIS data
  def lookup_via_legacy(address)
    coords = geocode_via_nominatim(address)
    return nil unless coords

    return nil unless in_san_francisco?(coords[:lat], coords[:lon])

    sf_result = SfDistrictGis.lookup(coords[:lat], coords[:lon])
    return nil unless sf_result

    all_districts = DistrictLookupService.lookup_all(lat: coords[:lat], lng: coords[:lon])
    districts = (all_districts || {}).merge("sf_supervisor" => sf_result[:district].to_s)

    {
      lat: coords[:lat],
      lng: coords[:lon],
      address_1: coords[:address_1],
      city: coords[:city] || "San Francisco",
      state: coords[:state] || "California",
      country: "US",
      county: "San Francisco",
      districts: districts,
      ocd_ids: [],
      primary_district_type: "sf_supervisor",
      primary_district_code: sf_result[:district].to_s,
      supervisor_name: sf_result[:supervisor],
      source: "legacy"
    }
  end

  # Basic geocoding fallback for non-US or unrecognized addresses
  def lookup_via_basic_geocoding(address)
    coords = geocode_via_nominatim(address)
    return nil unless coords

    country = coords[:country_code]&.upcase || "US"
    is_us = country == "US"

    {
      lat: coords[:lat],
      lng: coords[:lon],
      address_1: coords[:address_1],
      city: coords[:city],
      state: coords[:state],
      country: country,
      county: coords[:county],
      districts: {},
      ocd_ids: [],
      primary_district_type: nil,
      primary_district_code: nil,
      source: "basic_geocoding",
      is_international: !is_us
    }
  end

  def geocode_via_nominatim(address)
    normalized = normalize_address(address)

    uri = URI("https://nominatim.openstreetmap.org/search")
    uri.query = URI.encode_www_form(
      q: normalized,
      format: "json",
      limit: 1,
      addressdetails: 1
    )

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true
    http.open_timeout = 5
    http.read_timeout = 10

    request = Net::HTTP::Get.new(uri)
    request["User-Agent"] = "GarrysList/1.0"

    retries = 0
    begin
      response = http.request(request)
      data = JSON.parse(response.body)
    rescue Net::OpenTimeout, Net::ReadTimeout, Errno::ECONNRESET => e
      retries += 1
      if retries <= 1
        Rails.logger.warn("AddressGeocodeService: Geocoding retry #{retries} after #{e.class}")
        sleep(1.5)
        retry
      end
      Rails.logger.error("AddressGeocodeService: Geocoding failed after retry - #{e.class}: #{e.message}")
      return nil
    end

    return nil if data.empty?

    location = data.first
    addr = location["address"] || {}

    # Reject results without a street — means input was too vague
    unless addr["road"]
      Rails.logger.warn("AddressGeocodeService: Nominatim result has no road, too imprecise")
      return nil
    end

    address_1 = [addr["house_number"], addr["road"]].compact.join(" ")
    address_1 = nil if address_1.blank?

    {
      lat: location["lat"].to_f,
      lon: location["lon"].to_f,
      address_1: address_1,
      city: addr["city"] || addr["town"] || addr["municipality"],
      state: addr["state"],
      county: addr["county"],
      country_code: addr["country_code"]
    }
  end

  def normalize_address(address)
    normalized = address.strip

    # Detect cross street patterns: "X & Y", "X and Y", "X / Y", "X at Y"
    cross_street_match = normalized.match(/^([^&\/]+?)\s*(?:&|\/|\band\b|\bat\b)\s*([^,]+)/i)
    if cross_street_match
      street1 = normalize_street_name(cross_street_match[1].strip)
      street2 = normalize_street_name(cross_street_match[2].strip)

      remainder = normalized.sub(cross_street_match[0], "").strip
      remainder = remainder.sub(/^,\s*/, "")

      if remainder.present? && remainder.downcase.include?("san francisco")
        return "#{street1} & #{street2}, #{remainder}"
      elsif remainder.match?(/,\s*[A-Z]{2}\s*\d*$/i)
        return "#{street1} & #{street2}, #{remainder}"
      elsif remainder.downcase == "sf" || remainder.blank?
        return "#{street1} & #{street2}, San Francisco, CA"
      else
        return "#{street1} & #{street2}, #{remainder}"
      end
    end

    return normalized if normalized.downcase.include?("san francisco")

    if normalized.match?(/[,\s]\s*sf\s*$/i)
      normalized = normalized.gsub(/,\s*sf\s*$/i, "")
      normalized = normalized.gsub(/\s+sf\s*$/i, "")
      return "#{normalized}, San Francisco, CA"
    end

    if normalized.match?(/,\s*[A-Z]{2}\s*\d*$/i)
      return normalized
    end

    "#{normalized}, San Francisco, CA"
  end

  def normalize_street_name(street)
    street = street.strip
    return street if street.match?(/\b(st|street|ave|avenue|blvd|boulevard|dr|drive|rd|road|way|pl|place|ct|court|ln|lane|ter|terrace)\b/i)
    "#{street} Street"
  end

  def parse_address_parts(address)
    parts = address.split(",").map(&:strip)

    state = nil
    city = nil
    street = parts.first

    if parts.length >= 2
      last_part = parts.last
      state_match = last_part.match(/^([A-Z]{2})\s*\d*$/i)
      state = state_match[1].upcase if state_match

      city = parts[-2] if parts.length >= 3
      city ||= parts[1] if parts.length == 2 && !state_match
    end

    { street: street, city: city, state: state }
  end

  def in_san_francisco?(lat, lon)
    lat >= 37.70 && lat <= 37.85 && lon >= -122.52 && lon <= -122.35
  end
end
