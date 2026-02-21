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

      result = AddressGeocodeService.geocode(address)

      unless result
        return <<~RESULT
          I couldn't find that address. Please try including the city and country.

          Example: "123 Main St, San Francisco, CA" or "10 Downing Street, London, UK"
        RESULT
      end

      # Archive current location if address changed
      archive_current_location(reason: "user_move") if address_changed?(result)

      # Update user with new location data
      @user.update_from_geocode_result(result)

      # Build response
      format_district_response(result)
    rescue => e
      Rails.logger.error("SetAddressTool error: #{e.message}\n#{e.backtrace.join("\n")}")
      Sentry.capture_exception(e)
      "I had trouble with that address. Please try again with a full address including city and state."
    end

    private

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
  end
end
