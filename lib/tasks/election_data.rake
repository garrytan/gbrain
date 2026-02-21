namespace :election_data do
  desc "Sync election data from external APIs (Vote Smart, CA SOS, SF Elections)"
  task sync: :environment do
    include GracefulShutdown

    log_path = Rails.root.join("log/election_sync.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    def kill_file_name; "election_sync"; end

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ ELECTION DATA SYNC"
      log.call "  Log file: #{log_path}"
      log.call "  Kill file: touch tmp/.kill.election_sync"
      log.call "═" * 60

      mode = ENV["SYNC_MODE"]&.to_sym
      election = Election.upcoming.first

      log.call ""
      log.call "  Election: #{election&.name || 'none'}"
      log.call "  Mode: #{mode || 'auto-detect'}"
      log.call ""

      service = ElectionSyncService.new(mode: mode, election: election, logger: log)
      stats = service.run

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ ELECTION DATA SYNC COMPLETE (#{total_duration}s)"
      log.call "  Stats: #{stats.inspect}"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Sync ballot measures from SF Elections SODA for a given year"
  task :sync_measures, [:year] => :environment do |_t, args|
    year = args[:year]&.to_i || Date.current.year
    puts "═" * 60
    puts "▶ SYNC BALLOT MEASURES (year=#{year})"
    puts "═" * 60

    election = Election.where("EXTRACT(YEAR FROM date) = ?", year).first
    unless election
      puts "✗ No election found for #{year}"
      exit 1
    end

    puts "  Election: #{election.name}"
    puts ""

    service = SfElectionsService.new
    props = service.fetch_ballot_props(year)

    if props.empty?
      puts "  No ballot props found for #{year} in SF Elections SODA"
      puts "  (This is expected for future elections — data appears after props are placed)"
      exit 0
    end

    props.each do |p|
      ElectionImportService.import_ballot_measure(
        election: election,
        identifier: "Prop #{p[:letter]}",
        title: p[:title],
        result: p[:passed] ? "passed" : "failed",
        yes_votes: p[:yes_votes],
        no_votes: p[:no_votes],
        yes_pct: p[:yes_pct],
        no_pct: p[:no_pct],
        measure_type: p[:kind],
        placed_by: p[:placed_by]
      )
    end

    puts ""
    puts "═" * 60
    puts "✓ Synced #{props.length} ballot measures for #{year}"
    puts "═" * 60
  end

  desc "Show election data status and API configuration"
  task status: :environment do
    puts "═" * 60
    puts "▶ ELECTION DATA STATUS"
    puts "═" * 60

    # Upcoming election
    election = Election.upcoming.first
    if election
      days = (election.date - Date.current).to_i
      mode = SyncModeResolver.resolve(election)
      puts ""
      puts "  Upcoming election: #{election.name}"
      puts "  Date: #{election.date.strftime('%B %-d, %Y')} (#{days} days away)"
      puts "  Sync mode: #{mode}"
      puts "  Last synced: #{election.last_synced_at&.strftime('%Y-%m-%d %H:%M') || 'never'}"
      puts "  Reporting: #{election.reporting_pct || 'n/a'}%"
    else
      puts ""
      puts "  No upcoming election"
    end

    # Model counts
    puts ""
    puts "  ── Data Counts ──"
    puts "  Elections:       #{Election.count}"
    puts "  Offices:         #{Office.count}"
    puts "  Races:           #{Race.count}"
    puts "  Candidacies:     #{Candidacy.count}"
    puts "  Ballot measures: #{BallotMeasure.count}"
    puts "  Persons:         #{Person.count}"
    puts "  Incumbents:      #{Incumbent.count}"
    puts "  Jurisdictions:   #{Jurisdiction.count}"
    puts "  Districts:       #{District.count}"

    # API keys
    puts ""
    puts "  ── API Configuration ──"
    vote_smart_key = Rails.application.credentials.dig(:vote_smart, :api_key)
    puts "  Vote Smart API key: #{vote_smart_key.present? ? '✓ configured' : '✗ missing'}"
    puts "  CA SOS:             ✓ public (no key needed)"
    puts "  SF Elections SODA:  ✓ public (no key needed)"

    # Persons with Vote Smart IDs
    total_persons = Person.count
    with_vs_id = Person.where.not(vote_smart_id: nil).count
    with_ratings = Person.where("jsonb_array_length(COALESCE(interest_group_ratings, '[]'::jsonb)) > 0").count rescue 0
    puts ""
    puts "  ── Vote Smart Enrichment ──"
    puts "  Persons with Vote Smart ID: #{with_vs_id}/#{total_persons}"
    puts "  Persons with ratings:       #{with_ratings}/#{total_persons}"

    # Endorsements
    endorsed = Candidacy.where(gl_endorsement: :endorsed).count
    puts ""
    puts "  ── Endorsements ──"
    puts "  GL endorsed candidacies: #{endorsed}"

    puts ""
    puts "═" * 60
  end
end
