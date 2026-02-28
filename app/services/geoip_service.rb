class GeoipService
  DB_PATH = Rails.root.join("db/data/GeoLite2-City.mmdb")

  # Looks up an IP address and returns geographic coordinates + location info.
  # Returns nil for private IPs, unknown IPs, or when the database is unavailable.
  #
  #   GeoipService.lookup("8.8.8.8")
  #   # => { latitude: 37.386, longitude: -122.0838, city: "Mountain View", country: "US" }
  #
  #   GeoipService.lookup("127.0.0.1")
  #   # => nil
  def self.lookup(ip)
    return nil if ip.blank?
    return nil unless db_available?

    result = db.lookup(ip)
    return nil unless result&.found?

    {
      latitude: result.location.latitude,
      longitude: result.location.longitude,
      city: result.city.name,
      country: result.country.iso_code
    }
  rescue => e
    Rails.logger.warn("[GeoIP] Lookup failed for #{ip}: #{e.message}")
    nil
  end

  def self.db_available?
    if @db_available.nil?
      @db_available = File.exist?(DB_PATH)
    end
    @db_available
  end

  def self.db
    @db ||= MaxMindDB.new(DB_PATH.to_s)
  end

  # Reset cached state (used in tests and after downloading a new database)
  def self.reset!
    @db = nil
    @db_available = nil
  end
end
