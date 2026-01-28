module ChatTools
  class SetAddressTool < BaseTool
    def self.name
      "set_address"
    end

    def self.description
      "Set or clear the user's address. Accepts street addresses OR cross streets (e.g., 'Cumberland & Dolores'). Geocodes and determines relevant districts. Supports US addresses (full district lookup) and international addresses (stores location without district info). Pass null/empty to clear."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          address: {
            type: ["string", "null"],
            description: "Street address OR cross streets with city/state. Examples: '123 Main St, San Francisco, CA', 'Cumberland & Dolores, SF', 'Market and Castro'. Pass null or empty string to clear."
          }
        },
        required: ["address"]
      }
    end

    def call(input)
      input = input.with_indifferent_access
      address = input[:address]

      Rails.logger.info("SetAddressTool called with address: #{address.inspect}")

      # Clear address if null/empty
      if address.blank?
        clear_user_address
        return "Successfully cleared your address and district information from your profile."
      end

      # Try Google Maps geocoding first (most reliable)
      result = lookup_via_google_maps(address)

      # Fall back to Cicero API (comprehensive geocoding + district lookup for US)
      if result.nil?
        Rails.logger.info("SetAddressTool: Google Maps failed, trying Cicero")
        result = lookup_via_cicero(address)
      end

      # Fall back to legacy method for SF addresses if Cicero fails
      if result.nil?
        Rails.logger.info("SetAddressTool: Cicero failed, trying legacy method")
        result = lookup_via_legacy(address)
      end

      # Fall back to basic geocoding for non-US or unrecognized addresses
      if result.nil?
        Rails.logger.info("SetAddressTool: Trying Nominatim for possibly non-US address")
        result = lookup_via_basic_geocoding(address)
      end

      unless result
        return <<~RESULT
          I couldn't find that address. Please try including the city and country.

          Example: "123 Main St, San Francisco, CA" or "10 Downing Street, London, UK"
        RESULT
      end

      # Archive current location if address changed
      archive_current_location(reason: "user_move") if address_changed?(result)

      # Update user with new location data
      update_user_location(result)

      # Build response
      format_district_response(result)
    rescue => e
      Rails.logger.error("SetAddressTool error: #{e.message}\n#{e.backtrace.join("\n")}")
      Sentry.capture_exception(e)
      "I had trouble with that address. Please try again with a full address including city and state."
    end

    private

    # Primary lookup via Google Maps Geocoding API - most reliable
    def lookup_via_google_maps(address)
      api_key = Rails.application.credentials.dig(:google, :maps_api_key)
      return nil unless api_key.present?

      coords = geocode_via_google_maps(address, api_key)
      return nil unless coords

      Rails.logger.info("SetAddressTool: Google Maps geocoded to #{coords[:lat]}, #{coords[:lng]}")

      # Now look up districts using the coordinates
      districts = lookup_districts_for_coords(coords[:lat], coords[:lng])

      # Determine if US address
      is_us = coords[:country_code] == "US"

      # Determine primary district
      primary = determine_primary_district(districts, city: coords[:city], county: coords[:county])

      {
        lat: coords[:lat],
        lng: coords[:lng],
        address_1: coords[:address_1],
        city: coords[:city],
        state: coords[:state],
        country: coords[:country_code] || "US",
        county: coords[:county],
        districts: districts,
        primary_district_type: primary[:type],
        primary_district_code: primary[:code],
        source: "google_maps",
        is_international: !is_us
      }
    rescue => e
      Rails.logger.warn("SetAddressTool: Google Maps error: #{e.message}")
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
        Rails.logger.warn("SetAddressTool: Google Maps status: #{data['status']}")
        return nil
      end

      result = data["results"].first
      location = result["geometry"]["location"]
      components = result["address_components"]

      # Extract address components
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
    def lookup_districts_for_coords(lat, lng)
      districts = {}

      # Try Cicero first for comprehensive district lookup
      begin
        service = CiceroDistrictService.new
        cicero_result = service.lookup_coordinates(lat, lng)
        districts = cicero_result[:districts] if cicero_result
      rescue => e
        Rails.logger.warn("SetAddressTool: Cicero coord lookup failed: #{e.message}")
      end

      # Fall back to local GIS if Cicero didn't return districts
      if districts.empty?
        # SF supervisor district
        if in_san_francisco?(lat, lng)
          sf_result = SfDistrictGis.lookup(lat, lng)
          districts["sf_supervisor"] = sf_result[:district].to_s if sf_result
        end

        # Other districts via PostGIS
        local_districts = DistrictLookupService.lookup_all(lat: lat, lng: lng)
        districts.merge!(local_districts.stringify_keys) if local_districts
      end

      districts
    end

    def determine_primary_district(districts, city:, county:)
      return { type: nil, code: nil } if districts.blank?

      # Priority order based on location
      if city&.downcase&.include?("san francisco") && districts["sf_supervisor"]
        { type: "sf_supervisor", code: districts["sf_supervisor"] }
      elsif city&.downcase&.include?("oakland") && districts["oakland_city_council"]
        { type: "oakland_city_council", code: districts["oakland_city_council"] }
      elsif districts["us_congress"]
        { type: "us_congress", code: districts["us_congress"] }
      else
        # Return first available district
        type = districts.keys.first
        { type: type, code: districts[type] }
      end
    end

    # Lookup via Cicero API - geocodes and returns all districts
    def lookup_via_cicero(address)
      service = CiceroDistrictService.new
      result = service.lookup_address(address)

      return nil unless result && result[:districts].present?

      # Parse city/state from address if not in response
      parsed = parse_address_parts(address)

      # Determine primary district based on location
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
        primary_district_type: primary[:type],
        primary_district_code: primary[:code],
        credit_balance: result[:credit_balance],
        source: "cicero"
      }
    rescue CiceroDistrictService::CiceroError => e
      Rails.logger.warn("SetAddressTool: Cicero API error: #{e.message}")
      nil
    end

    # Fallback lookup using Nominatim geocoding + local GIS data
    def lookup_via_legacy(address)
      coords = geocode_via_nominatim(address)
      return nil unless coords

      # Only works for San Francisco addresses
      return nil unless in_san_francisco?(coords[:lat], coords[:lon])

      # Look up SF supervisor district
      sf_result = SfDistrictGis.lookup(coords[:lat], coords[:lon])
      return nil unless sf_result

      # Look up other districts via PostGIS
      all_districts = DistrictLookupService.lookup_all(lat: coords[:lat], lng: coords[:lon])

      # Merge SF supervisor into districts hash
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
        primary_district_type: "sf_supervisor",
        primary_district_code: sf_result[:district].to_s,
        supervisor_name: sf_result[:supervisor],
        source: "legacy"
      }
    end

    # Basic geocoding fallback for non-US or unrecognized addresses
    # Stores location without district information
    def lookup_via_basic_geocoding(address)
      coords = geocode_via_nominatim(address)
      return nil unless coords

      # Determine country from Nominatim response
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
        districts: {},  # No district lookup for non-US
        primary_district_type: nil,
        primary_district_code: nil,
        source: "basic_geocoding",
        is_international: !is_us
      }
    end

    def geocode_via_nominatim(address)
      normalized = normalize_address(address)

      Rails.logger.info("SetAddressTool geocoding via Nominatim: #{normalized.inspect}")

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
          Rails.logger.warn("SetAddressTool: Geocoding retry #{retries} after #{e.class}")
          sleep(1.5)
          retry
        end
        Rails.logger.error("SetAddressTool: Geocoding failed after retry - #{e.class}: #{e.message}")
        return nil
      end

      return nil if data.empty?

      location = data.first
      addr = location["address"] || {}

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

    def clear_user_address
      # Archive before clearing if there's an existing address
      archive_current_location(reason: "address_cleared") if @user.address_1.present?

      @user.update!(
        address_1: nil,
        address_2: nil,
        city: nil,
        state: nil,
        country: nil,
        county: nil,
        latitude: nil,
        longitude: nil,
        supervisor_district: nil,
        primary_district_type: nil,
        primary_district_code: nil,
        districts: {}
      )
    end

    def address_changed?(result)
      return false unless @user.address_1.present?

      # Consider it changed if coordinates differ significantly (> 100m)
      return true unless @user.latitude && @user.longitude

      lat_diff = (@user.latitude - result[:lat]).abs
      lng_diff = (@user.longitude - result[:lng]).abs

      # ~0.001 degrees is roughly 100 meters
      lat_diff > 0.001 || lng_diff > 0.001
    end

    def archive_current_location(reason:)
      return unless @user.address_1.present?

      history = @user.location_history || []
      history.unshift({
        "effective_date" => Date.current.iso8601,
        "reason" => reason,
        "address" => [@user.address_1, @user.city, @user.state].compact.join(", "),
        "lat" => @user.latitude,
        "lng" => @user.longitude,
        "districts" => @user.districts,
        "primary_district_type" => @user.primary_district_type,
        "primary_district_code" => @user.primary_district_code
      })

      # Keep only last 10 entries
      @user.update!(location_history: history.first(10))
    end

    def update_user_location(result)
      # Extract SF supervisor district for backwards compatibility
      sf_supervisor = result[:districts]["sf_supervisor"]&.to_i
      sf_supervisor = nil if sf_supervisor == 0

      @user.update!(
        address_1: result[:address_1],
        city: result[:city],
        state: result[:state],
        country: result[:country] || "US",
        county: result[:county],
        latitude: result[:lat],
        longitude: result[:lng],
        districts: result[:districts],
        primary_district_type: result[:primary_district_type],
        primary_district_code: result[:primary_district_code],
        supervisor_district: sf_supervisor  # backwards compatibility
      )
    end

    def format_district_response(result)
      # Build address display - handle cross streets and partial addresses
      address_parts = [result[:address_1], result[:city], result[:state]].compact
      address_parts << result[:country] if result[:country] && result[:country] != "US"
      address_display = address_parts.join(", ")

      lines = ["**Location saved**: #{address_display}"]
      lines << ""

      districts = result[:districts] || {}

      # Check if this is an international address with no district info
      if result[:is_international] || (districts.empty? && result[:country] != "US")
        lines << "I've saved your location. Since you're outside the US, I can't look up your electoral districts, but I can still help you understand US politics and what's happening in places like San Francisco."
        return lines.join("\n")
      end

      # Check if we have any district info at all
      if districts.empty?
        lines << "I've saved your location but couldn't determine your specific districts. If you're in the US, try providing a full street address with city and state."
        return lines.join("\n")
      end

      # Primary district first
      if result[:primary_district_type]
        primary_label = format_district_label(result[:primary_district_type])
        lines << "**#{primary_label}**: #{result[:primary_district_code]}"

        # Add supervisor name if available (SF legacy)
        if result[:supervisor_name]
          lines[-1] += " (Supervisor: #{result[:supervisor_name]})"
        end
      end

      # Federal districts
      lines << "**US Congressional District**: #{districts['us_congress']}" if districts["us_congress"]

      # State districts (dynamic based on state)
      state_prefix = result[:state]&.split&.first&.downcase || "ca"
      assembly_key = districts.keys.find { |k| k.end_with?("_assembly") }
      senate_key = districts.keys.find { |k| k.end_with?("_senate") && k != "us_senate" }

      lines << "**State Assembly District**: #{districts[assembly_key]}" if assembly_key && districts[assembly_key]
      lines << "**State Senate District**: #{districts[senate_key]}" if senate_key && districts[senate_key]

      # County
      lines << "**County**: #{result[:county]}" if result[:county]

      lines << ""
      lines << "I've saved your location and district information."

      # Add verification link for SF
      if result[:city]&.downcase&.include?("san francisco")
        lines << ""
        lines << "Verify at: https://sfelections.sfgov.org/your-polling-place"
      end

      lines.join("\n")
    end

    def format_district_label(district_type)
      case district_type
      when "sf_supervisor" then "SF Supervisor District"
      when "oakland_city_council" then "Oakland City Council District"
      when /^(\w+)_assembly$/ then "#{$1.upcase} Assembly District"
      when /^(\w+)_senate$/ then "#{$1.upcase} State Senate District"
      else district_type.titleize
      end
    end

    def parse_address_parts(address)
      # Simple address parsing - extract street, city, state
      parts = address.split(",").map(&:strip)

      state = nil
      city = nil
      street = parts.first

      if parts.length >= 2
        # Last part might be "CA 94102" or just "CA"
        last_part = parts.last
        state_match = last_part.match(/^([A-Z]{2})\s*\d*$/i)
        state = state_match[1].upcase if state_match

        # Second to last is usually city
        city = parts[-2] if parts.length >= 3
        city ||= parts[1] if parts.length == 2 && !state_match
      end

      { street: street, city: city, state: state }
    end

    def normalize_address(address)
      normalized = address.strip

      # Detect cross street patterns: "X & Y", "X and Y", "X / Y", "X at Y"
      cross_street_match = normalized.match(/^([^&\/]+?)\s*(?:&|and|\/|at)\s*([^,]+)/i)
      if cross_street_match
        street1 = normalize_street_name(cross_street_match[1].strip)
        street2 = normalize_street_name(cross_street_match[2].strip)

        # Check if city/state already specified after the cross streets
        remainder = normalized.sub(cross_street_match[0], "").strip
        remainder = remainder.sub(/^,\s*/, "")  # Remove leading comma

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

      # Already has full "San Francisco"
      return normalized if normalized.downcase.include?("san francisco")

      # Check if ends with ", SF" or " SF" (the city abbreviation, not a state)
      if normalized.match?(/[,\s]\s*sf\s*$/i)
        # Remove the SF abbreviation and add full San Francisco
        normalized = normalized.gsub(/,\s*sf\s*$/i, "")
        normalized = normalized.gsub(/\s+sf\s*$/i, "")
        return "#{normalized}, San Francisco, CA"
      end

      # Check if already has a real state abbreviation (2 letters at end, but not SF)
      if normalized.match?(/,\s*[A-Z]{2}\s*\d*$/i)
        return normalized
      end

      # No city/state, assume SF
      "#{normalized}, San Francisco, CA"
    end

    # Expand common street abbreviations for better geocoding
    def normalize_street_name(street)
      street = street.strip
      # Don't add "Street" if it already has a suffix
      return street if street.match?(/\b(st|street|ave|avenue|blvd|boulevard|dr|drive|rd|road|way|pl|place|ct|court|ln|lane|ter|terrace)\b/i)

      # For bare street names, append "Street" to help geocoder
      "#{street} Street"
    end

    def in_san_francisco?(lat, lon)
      lat >= 37.70 && lat <= 37.85 && lon >= -122.52 && lon <= -122.35
    end
  end
end
