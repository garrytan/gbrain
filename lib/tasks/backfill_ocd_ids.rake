namespace :ocd_ids do
  desc "Backfill ocd_ids for users with existing Cicero-style district data"
  task backfill_users: :environment do
    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S')}] #{msg}" }

    users = User.where.not(districts: [nil, "{}"]).where("districts::text != '{}'")
    total = users.count
    updated = 0
    skipped = 0

    log.call("Starting OCD ID backfill for #{total} users with district data")

    users.find_each do |user|
      districts = user.districts
      next if districts.blank? || districts.empty?

      has_full_data = districts.key?("us_congress") ||
        districts.keys.any? { |k| k.end_with?("_assembly", "_senate") }
      unless has_full_data
        skipped += 1
        next
      end

      ocd_ids = OcdIdBuilder.from_cicero_districts(districts, city: user.city, state: user.state)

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

    races = Race.where(ocd_id: [nil, ""])
    total = races.count
    updated = 0

    log.call("Backfilling ocd_id for #{total} races")

    races.find_each do |race|
      ocd_id = OcdIdBuilder.for_race_record(race)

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
      ocd_id = OcdIdBuilder.from_scope(scope_key: m.scope_key, scope_value: m.scope_value)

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
