class DistrictLookupService
  DISTRICT_TYPES = %w[supervisor assembly senate congressional dccc bart].freeze

  class << self
    # Look up all district types for a lat/lng point
    def lookup_all(lat:, lng:)
      results = {}

      DISTRICT_TYPES.each do |type|
        results[type.to_sym] = lookup_type(lat: lat, lng: lng, type: type)
      end

      results
    end

    # Look up a specific district type
    def lookup_type(lat:, lng:, type:)
      # First try PostGIS query if district boundaries are loaded
      district = District.by_type(type).containing_point(lat, lng).first
      return district.code if district

      # Fall back to local data for SF supervisor districts
      if type == "supervisor"
        result = SfDistrictGis.lookup(lat, lng)
        return result[:district] if result
      end

      nil
    end

    # Update all district info for a user
    def update_user_districts(user)
      return unless user.latitude.present? && user.longitude.present?

      districts = lookup_all(lat: user.latitude.to_f, lng: user.longitude.to_f)

      # Merge with existing districts (preserve any manually set)
      merged = user.districts.symbolize_keys.merge(districts.compact)

      user.update!(districts: merged)
      merged
    end

    # Geocode an address and look up all districts
    def lookup_from_address(address, city: "San Francisco", state: "CA")
      coords = geocode_address(address, city: city, state: state)
      return nil unless coords

      {
        coordinates: coords,
        districts: lookup_all(lat: coords[:lat], lng: coords[:lng])
      }
    end

    private

    def geocode_address(address, city:, state:)
      full_address = "#{address}, #{city}, #{state}"

      uri = URI("https://nominatim.openstreetmap.org/search")
      uri.query = URI.encode_www_form(
        q: full_address,
        format: "json",
        limit: 1,
        addressdetails: 1
      )

      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = true
      http.open_timeout = 5
      http.read_timeout = 5

      request = Net::HTTP::Get.new(uri)
      request["User-Agent"] = "GarrysList/1.0"

      response = http.request(request)
      data = JSON.parse(response.body)

      return nil if data.empty?

      location = data.first
      {
        lat: location["lat"].to_f,
        lng: location["lon"].to_f
      }
    rescue => e
      Rails.logger.error("DistrictLookupService geocode error: #{e.message}")
      nil
    end
  end
end
