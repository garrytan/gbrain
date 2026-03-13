namespace :ocd_ids do
  desc "Backfill ocd_ids for users with existing Cicero-style district data"
  task backfill_users: :environment do
    log = ->(msg) {
      puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}"
    }

    # Mapping from legacy district keys to OCD ID templates
    # %{value} is the district_id, %{state} is lowercase state code
    synthesize = ->(districts, city, state) {
      ocd_ids = []
      state_code = state&.downcase&.gsub(/\s+/, "_")

      # Handle common states by full name -> code
      state_abbrev = {
        "california" => "ca", "texas" => "tx", "new_york" => "ny",
        "florida" => "fl", "illinois" => "il", "pennsylvania" => "pa",
        "ohio" => "oh", "georgia" => "ga", "michigan" => "mi",
        "washington" => "wa", "oregon" => "or", "colorado" => "co",
        "virginia" => "va", "maryland" => "md", "massachusetts" => "ma",
        "new_jersey" => "nj", "connecticut" => "ct", "arizona" => "az",
        "north_carolina" => "nc", "south_carolina" => "sc",
        "new_hampshire" => "nh", "new_mexico" => "nm",
        "rhode_island" => "ri", "west_virginia" => "wv",
        "north_dakota" => "nd", "south_dakota" => "sd",
        "minnesota" => "mn", "wisconsin" => "wi", "iowa" => "ia",
        "missouri" => "mo", "indiana" => "in", "tennessee" => "tn",
        "kentucky" => "ky", "alabama" => "al", "mississippi" => "ms",
        "louisiana" => "la", "arkansas" => "ar", "oklahoma" => "ok",
        "kansas" => "ks", "nebraska" => "ne", "utah" => "ut",
        "nevada" => "nv", "idaho" => "id", "montana" => "mt",
        "wyoming" => "wy", "hawaii" => "hi", "alaska" => "ak",
        "maine" => "me", "vermont" => "vt", "delaware" => "de",
        "district_of_columbia" => "dc",
        "puerto_rico" => "pr", "guam" => "gu", "bayamón" => "pr",
        "virgin_islands" => "vi", "american_samoa" => "as"
      }
      state_code = state_abbrev[state_code] || state_code

      # Fallback: extract state code from district keys like "pr_senate" or "ny_assembly"
      if state_code.nil? || state_code.length > 2
        district_prefix = districts.keys.find { |k| k.match?(/^[a-z]{2}_(senate|assembly)$/) }
        state_code = district_prefix[0..1] if district_prefix
      end
      state_code = state_code[0..1] if state_code && state_code.length > 2

      return ocd_ids unless state_code

      districts.each do |key, value|
        next if value.blank?

        case key
        when "us_congress"
          ocd_ids << "ocd-division/country:us/state:#{state_code}/cd:#{value}"
        when "us_senate", "state_exec"
          ocd_ids << "ocd-division/country:us/state:#{state_code}"
        when /^(.+)_assembly$/
          ocd_ids << "ocd-division/country:us/state:#{state_code}/sldl:#{value}"
        when /^(.+)_senate$/
          ocd_ids << "ocd-division/country:us/state:#{state_code}/sldu:#{value}"
        when "national_exec"
          ocd_ids << "ocd-division/country:us"
        when "local_exec"
          place = value.to_s.downcase.gsub(/\s+/, "_")
          ocd_ids << "ocd-division/country:us/state:#{state_code}/place:#{place}"
        when "sf_supervisor", "local"
          city_name = city&.downcase&.gsub(/\s+/, "_")
          if city_name == "san_francisco"
            ocd_ids << "ocd-division/country:us/state:ca/county:san_francisco/council_district:#{value}"
          end
          # Skip ambiguous "local" for non-SF cities (can't determine OCD ID)
        end
      end

      ocd_ids.uniq
    }

    users = User.where.not(districts: [nil, "{}"]).where("districts::text != '{}'")
    total = users.count
    updated = 0
    skipped = 0

    log.call("Starting OCD ID backfill for #{total} users with district data")

    users.find_each do |user|
      districts = user.districts
      next if districts.blank? || districts.empty?

      # All or nothing: only backfill users with full Cicero data
      has_full_data = districts.key?("us_congress") ||
        districts.keys.any? { |k| k.end_with?("_assembly", "_senate") }
      unless has_full_data
        skipped += 1
        next
      end

      ocd_ids = synthesize.call(districts, user.city, user.state)

      if ocd_ids.any?
        user.update_columns(ocd_ids: ocd_ids)
        updated += 1
      else
        skipped += 1
      end

      log.call("Progress: #{updated + skipped}/#{total} (#{updated} updated, #{skipped} skipped)") if (updated + skipped) % 100 == 0
    end

    log.call("Done. #{updated} users updated, #{skipped} skipped (no mappable districts)")
  end

  desc "Backfill ocd_id for races from district_type/district_number"
  task backfill_races: :environment do
    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

    # Map race district_type to OCD ID pattern
    # Most races are in SF/CA for now
    races = Race.where(ocd_id: [nil, ""])
    total = races.count
    updated = 0

    log.call("Backfilling ocd_id for #{total} races")

    races.find_each do |race|
      ocd_id = case race.district_type
      when "citywide", nil, ""
        case race.jurisdiction&.downcase
        when "san francisco"
          "ocd-division/country:us/state:ca/place:san_francisco"
        when "california"
          "ocd-division/country:us/state:ca"
        end
      when "supervisor"
        "ocd-division/country:us/state:ca/county:san_francisco/council_district:#{race.district_number}" if race.district_number
      when "assembly"
        "ocd-division/country:us/state:ca/sldl:#{race.district_number}" if race.district_number
      when "senate"
        "ocd-division/country:us/state:ca/sldu:#{race.district_number}" if race.district_number
      when "congressional"
        "ocd-division/country:us/state:ca/cd:#{race.district_number}" if race.district_number
      when "bart"
        "ocd-division/country:us/state:ca/special_district:bart/district:#{race.district_number}" if race.district_number
      when "school_board"
        "ocd-division/country:us/state:ca/place:san_francisco/school_district:sfusd" if race.jurisdiction&.downcase == "san francisco"
      when "dccc"
        "ocd-division/country:us/state:ca/place:san_francisco/party:democratic/committee:dccc"
      end

      if ocd_id
        race.update_columns(ocd_id: ocd_id)
        updated += 1
      end
    end

    log.call("Done. #{updated}/#{total} races updated")
  end

  desc "Backfill ocd_id for ballot measures from scope_key/scope_value"
  task backfill_measures: :environment do
    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

    measures = BallotMeasure.where(ocd_id: [nil, ""])
    total = measures.count
    updated = 0

    log.call("Backfilling ocd_id for #{total} ballot measures")

    measures.find_each do |m|
      ocd_id = if m.scope_key.blank?
        nil # Unscoped measures stay nil (show to everyone)
      else
        case m.scope_key
        when "state_exec"
          state = m.scope_value&.downcase
          "ocd-division/country:us/state:#{state}" if state
        when "local_exec"
          place = m.scope_value&.downcase&.gsub(/\s+/, "_")
          "ocd-division/country:us/state:ca/place:#{place}" if place
        when "national_exec"
          "ocd-division/country:us"
        end
      end

      if ocd_id
        m.update_columns(ocd_id: ocd_id)
        updated += 1
      end
    end

    log.call("Done. #{updated}/#{total} measures updated")
  end

  desc "Run all OCD ID backfills"
  task backfill_all: [:backfill_users, :backfill_races, :backfill_measures]
end
