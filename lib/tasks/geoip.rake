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
    download_uri = URI(url)
    max_redirects = 5
    max_redirects.times do
      Net::HTTP.start(download_uri.host, download_uri.port, use_ssl: download_uri.scheme == "https") do |http|
        request = Net::HTTP::Get.new(download_uri)
        http.request(request) do |response|
          case response
          when Net::HTTPSuccess
            File.open(tar_path, "wb") do |file|
              response.read_body { |chunk| file.write(chunk) }
            end
            download_uri = nil # signal success
          when Net::HTTPRedirection
            download_uri = URI(response["location"])
            puts "Following redirect to #{download_uri.host}..."
          else
            puts "ERROR: Download failed with HTTP #{response.code}"
            puts response.body
            exit 1
          end
        end
      end
      break if download_uri.nil?
    end
    if download_uri
      puts "ERROR: Too many redirects"
      exit 1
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

  desc "Backfill LoginEvent records from sessions + user IPs (two-source)"
  task backfill_login_events: :environment do
    # Source 1: Existing sessions with GeoIP data
    sessions = Session.where.not(login_latitude: nil)
    total_sessions = sessions.count
    puts "Source 1: Creating LoginEvents from #{total_sessions} sessions with GeoIP data..."

    created = 0
    sessions.find_each do |sess|
      LoginEvent.create!(
        user_id: sess.user_id,
        ip_address: sess.ip_address,
        latitude: sess.login_latitude,
        longitude: sess.login_longitude,
        city: sess.login_city,
        country: sess.login_country,
        user_agent: sess.user_agent,
        created_at: sess.created_at
      )
      created += 1
      puts "Source 1 progress: #{created}/#{total_sessions}" if created % 500 == 0
    end
    puts "Source 1 done: #{created} LoginEvents created from sessions."

    # Source 2: Users with last_sign_in_ip but no LoginEvents yet
    # (their sessions were already deleted on logout)
    users = User.where.not(last_sign_in_ip: nil)
                .where.not(id: LoginEvent.select(:user_id).distinct)
    total_users = users.count
    puts "Source 2: Creating LoginEvents from #{total_users} users via GeoIP lookup..."

    resolved = 0
    skipped = 0
    users.find_each do |user|
      geo = GeoipService.lookup(user.last_sign_in_ip)
      LoginEvent.create!(
        user: user,
        ip_address: user.last_sign_in_ip,
        latitude: geo&.dig(:latitude),
        longitude: geo&.dig(:longitude),
        city: geo&.dig(:city),
        country: geo&.dig(:country),
        created_at: user.last_sign_in_at || user.updated_at
      )
      if geo
        resolved += 1
      else
        skipped += 1
      end
      puts "Source 2 progress: #{resolved + skipped}/#{total_users}" if (resolved + skipped) % 500 == 0
    end
    puts "Source 2 done: #{resolved} resolved, #{skipped} without GeoIP (IP still logged)."

    puts "Backfill complete. Total LoginEvents: #{LoginEvent.count}"
  end
end
