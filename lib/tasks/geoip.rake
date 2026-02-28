namespace :geoip do
  desc "Download MaxMind GeoLite2-City database"
  task download: :environment do
    require "net/http"
    require "fileutils"

    license_key = Rails.application.credentials.dig(:maxmind, :license_key)
    unless license_key
      puts "ERROR: MaxMind license key not found in credentials."
      puts "Add it with: bin/rails credentials:edit"
      puts "  maxmind:"
      puts "    license_key: YOUR_KEY"
      exit 1
    end

    dest = Rails.root.join("db/data")
    FileUtils.mkdir_p(dest)

    url = "https://download.maxmind.com/app/geoip_download?edition_id=GeoLite2-City&license_key=#{license_key}&suffix=tar.gz"
    tar_path = dest.join("GeoLite2-City.tar.gz")

    puts "Downloading GeoLite2-City database..."
    uri = URI(url)
    Net::HTTP.start(uri.host, uri.port, use_ssl: true) do |http|
      request = Net::HTTP::Get.new(uri)
      http.request(request) do |response|
        if response.code == "200"
          File.open(tar_path, "wb") do |file|
            response.read_body { |chunk| file.write(chunk) }
          end
        else
          puts "ERROR: Download failed with HTTP #{response.code}"
          puts response.body
          exit 1
        end
      end
    end

    puts "Extracting..."
    system("tar", "-xzf", tar_path.to_s, "-C", dest.to_s, "--strip-components=1", "--include=*.mmdb")
    File.delete(tar_path) if File.exist?(tar_path)

    if File.exist?(dest.join("GeoLite2-City.mmdb"))
      puts "Done. Database saved to #{dest.join('GeoLite2-City.mmdb')}"
      GeoipService.reset!
    else
      puts "ERROR: .mmdb file not found after extraction"
      exit 1
    end
  end

  desc "Backfill GeoIP lat/lng/city/country on existing sessions"
  task backfill_sessions: :environment do
    unless GeoipService.db_available?
      puts "ERROR: GeoIP database not found at #{GeoipService::DB_PATH}"
      puts "Run: bin/rails geoip:download"
      exit 1
    end

    sessions = Session.where(login_latitude: nil).where.not(ip_address: nil)
    total = sessions.count
    puts "Backfilling GeoIP for #{total} sessions..."

    resolved = 0
    skipped = 0
    sessions.find_each do |session|
      geo = GeoipService.lookup(session.ip_address)
      if geo
        session.update_columns(
          login_latitude: geo[:latitude],
          login_longitude: geo[:longitude],
          login_city: geo[:city],
          login_country: geo[:country]
        )
        resolved += 1
      else
        skipped += 1
      end
      if (resolved + skipped) % 500 == 0
        puts "Progress: #{resolved + skipped}/#{total} (#{resolved} resolved, #{skipped} skipped)"
      end
    end

    puts "Done. #{resolved} resolved, #{skipped} skipped (private IPs, unknown, etc.)"
  end
end
