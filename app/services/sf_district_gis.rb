require 'csv'

class SfDistrictGis
  DATA_PATH = Rails.root.join('db', 'data', 'sf_supervisor_districts.csv')

  class << self
    def lookup(lat, lon)
      load_districts unless @districts

      @districts.each do |district|
        if point_in_multipolygon?(lat, lon, district[:polygons])
          return {
            district: district[:number],
            supervisor: district[:supervisor],
            name: district[:name]
          }
        end
      end

      nil
    end

    def load_districts
      @districts = []

      CSV.foreach(DATA_PATH, headers: true) do |row|
        polygons = parse_multipolygon(row['multipolygon'])

        @districts << {
          number: row['sup_dist_num'].to_i,
          supervisor: row['sup_name'],
          name: row['sup_dist_name'],
          polygons: polygons
        }
      end

      Rails.logger.info "SfDistrictGis: Loaded #{@districts.length} districts"
      @districts
    end

    def reload!
      @districts = nil
      load_districts
    end

    private

    def parse_multipolygon(wkt)
      return [] unless wkt

      # Parse WKT MULTIPOLYGON format
      # MULTIPOLYGON (((-122.38 37.76, -122.39 37.77, ...)), ((...)))
      polygons = []

      # Extract polygon strings
      wkt.scan(/\(\(([^()]+(?:\([^()]+\)[^()]*)*)\)\)/).each do |match|
        polygon_str = match[0]

        # Handle holes - for now just use outer ring
        rings = polygon_str.split(/\),\s*\(/)
        outer_ring = rings.first.gsub(/[()]/, '')

        coords = outer_ring.split(',').map do |coord_str|
          parts = coord_str.strip.split(/\s+/)
          { lon: parts[0].to_f, lat: parts[1].to_f }
        end

        polygons << coords if coords.length > 2
      end

      polygons
    end

    def point_in_multipolygon?(lat, lon, polygons)
      polygons.any? { |polygon| point_in_polygon?(lat, lon, polygon) }
    end

    def point_in_polygon?(lat, lon, polygon)
      # Ray casting algorithm
      n = polygon.length
      inside = false

      j = n - 1
      n.times do |i|
        xi, yi = polygon[i][:lon], polygon[i][:lat]
        xj, yj = polygon[j][:lon], polygon[j][:lat]

        if ((yi > lat) != (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)
          inside = !inside
        end

        j = i
      end

      inside
    end
  end
end
