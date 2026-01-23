module ChatTools
  class SetAddressTool < BaseTool
    def self.name
      "set_address"
    end

    def self.description
      "Set or clear the user's address. When setting an address, this geocodes it, determines their SF Supervisor district, and saves both to their profile. Pass null/empty to clear their address and district."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          address: {
            type: ["string", "null"],
            description: "The street address in San Francisco (e.g., '93 Cumberland St'). Pass null or empty string to clear the user's address and district."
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
        @user.update!(
          address_1: nil,
          address_2: nil,
          city: nil,
          state: nil,
          supervisor_district: nil
        )
        return "Successfully cleared your address and district information from your profile."
      end

      # Geocode the address
      coords = geocode_address(address)

      unless coords
        return <<~RESULT
          I couldn't find that address. Please make sure it's a valid San Francisco address.

          You can verify your district at: https://sfelections.sfgov.org/your-polling-place
        RESULT
      end

      # Check if in San Francisco
      unless in_san_francisco?(coords[:lat], coords[:lon])
        return "That address doesn't appear to be in San Francisco. This tool only works for SF addresses."
      end

      # Look up district using official GIS data
      result = SfDistrictGis.lookup(coords[:lat], coords[:lon])

      if result
        # Look up all districts using the multi-district service
        all_districts = DistrictLookupService.lookup_all(lat: coords[:lat], lng: coords[:lon])

        # Save address, coordinates, and all districts to user profile
        @user.update!(
          supervisor_district: result[:district],
          address_1: coords[:address_1],
          address_2: coords[:address_2],
          city: coords[:city],
          state: coords[:state],
          latitude: coords[:lat],
          longitude: coords[:lon],
          districts: all_districts.compact
        )

        # Build district info string
        district_lines = ["**SF Supervisor District**: #{result[:district]} (Supervisor: #{result[:supervisor]})"]
        district_lines << "**CA Assembly District**: #{all_districts[:assembly]}" if all_districts[:assembly]
        district_lines << "**CA State Senate District**: #{all_districts[:senate]}" if all_districts[:senate]
        district_lines << "**US Congressional District**: #{all_districts[:congressional]}" if all_districts[:congressional]
        district_lines << "**DCCC District**: #{all_districts[:dccc]}" if all_districts[:dccc]

        <<~RESULT
          **Address**: #{address}
          #{district_lines.join("\n")}

          I've saved your address and district information to your profile.

          Verify at: https://sfelections.sfgov.org/your-polling-place
        RESULT
      else
        <<~RESULT
          I found the location but couldn't match it to a supervisor district.

          Coordinates: #{coords[:lat]}, #{coords[:lon]}

          Please verify your district at: https://sfelections.sfgov.org/your-polling-place
          Once you know your district (1-11), let me know and I'll save it.
        RESULT
      end
    rescue => e
      Rails.logger.error("SetAddressTool error: #{e.message}\n#{e.backtrace.first(5).join("\n")}")
      "I had trouble with that address. Please verify your district at https://sfelections.sfgov.org/your-polling-place and let me know which district (1-11) you're in."
    end

    private

    def geocode_address(address)
      # Normalize common SF abbreviations and ensure we have a full address
      normalized = normalize_sf_address(address)

      Rails.logger.info("SetAddressTool geocoding: #{normalized.inspect} (original: #{address.inspect})")

      # Use Nominatim (OpenStreetMap) for free geocoding with address details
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
      http.read_timeout = 10  # Increased for slow responses

      request = Net::HTTP::Get.new(uri)
      request["User-Agent"] = "GarrysList/1.0"

      # Retry once on transient failures (rate limiting, timeouts)
      retries = 0
      begin
        response = http.request(request)
        data = JSON.parse(response.body)
      rescue Net::OpenTimeout, Net::ReadTimeout, Errno::ECONNRESET => e
        retries += 1
        if retries <= 1
          Rails.logger.warn("SetAddressTool: Geocoding retry #{retries} after #{e.class}")
          sleep(1.5)  # Nominatim rate limit is 1 req/sec
          retry
        end
        Rails.logger.error("SetAddressTool: Geocoding failed after retry - #{e.class}: #{e.message}")
        return nil
      end

      if data.empty?
        Rails.logger.warn("SetAddressTool: Nominatim returned no results for: #{normalized}")
        return nil
      end

      location = data.first
      addr = location["address"] || {}

      # Build address_1 from house number and road
      address_1 = [addr["house_number"], addr["road"]].compact.join(" ")
      address_1 = nil if address_1.blank?

      {
        lat: location["lat"].to_f,
        lon: location["lon"].to_f,
        address_1: address_1,
        address_2: addr["unit"] || addr["apartment"],
        city: addr["city"] || addr["town"] || addr["municipality"] || "San Francisco",
        state: addr["state"] || "California"
      }
    end

    def in_san_francisco?(lat, lon)
      # Rough bounding box for SF
      lat >= 37.70 && lat <= 37.85 && lon >= -122.52 && lon <= -122.35
    end

    def normalize_sf_address(address)
      # Remove common SF abbreviations and normalize
      normalized = address.strip

      # Check if already has full "San Francisco"
      return normalized if normalized.downcase.include?("san francisco")

      # Remove ", SF" or ", sf" suffix and add proper city/state
      # This handles inputs like "560 20th St, SF"
      normalized = normalized.gsub(/,\s*sf\s*$/i, "")

      # Also handle "SF" without comma at end
      normalized = normalized.gsub(/\s+sf\s*$/i, "")

      "#{normalized}, San Francisco, CA"
    end
  end
end
