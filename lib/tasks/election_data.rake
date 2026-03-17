namespace :election_data do
  desc "Discover election data from all sources (Vote Smart, Ballotpedia, CA SOS, SF Elections)"
  task discover: :environment do
    log_path = Rails.root.join("log/election_discover.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    year = ENV.fetch("YEAR", Date.current.year).to_i
    states = ENV.fetch("STATES", "CA").split(",").map(&:strip)

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ ELECTION DATA DISCOVERY"
      log.call "  Log file: #{log_path}"
      log.call "  Year: #{year}"
      log.call "  States: #{states.join(', ')}"
      log.call "═" * 60

      result = ElectionDiscoveryService.new(verbose: true).discover!(year: year, states: states)

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ DISCOVERY COMPLETE (#{total_duration}s)"
      log.call "  Races: #{result[:totals][:races]}"
      log.call "  Candidates: #{result[:totals][:candidates]}"
      log.call "  Measures: #{result[:totals][:measures]}"
      log.call "  Errors: #{result[:errors].size}"
      result[:errors].each { |e| log.call "    - #{e}" }
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Enrich all verified races/measures (bios, summaries) across all elections. FORCE=1 to regenerate existing bios."
  task enrich: :environment do
    log_path = Rails.root.join("log/election_enrich.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    type = ENV.fetch("TYPE", "all")
    force = ENV["FORCE"] == "1"

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ ELECTION DATA ENRICHMENT (type=#{type}#{', FORCE' if force})"
      log.call "  Log file: #{log_path}"
      log.call "═" * 60

      ElectionEnrichmentJob.perform_now(nil, type, verbose: true, force: force)

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ ENRICHMENT COMPLETE (#{total_duration}s)"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "Run post-discovery deduplication on election data"
  task deduplicate: :environment do
    log_path = Rails.root.join("log/election_deduplicate.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    election_id = ENV["ELECTION_ID"]
    verbose = ENV["VERBOSE"] == "1"

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ ELECTION DATA DEDUPLICATION"
      log.call "  Log file: #{log_path}"
      log.call "═" * 60

      election = election_id ? Election.find(election_id) : nil
      result = ElectionDeduplicationService.new(verbose: verbose).deduplicate!(election: election)

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ DEDUPLICATION COMPLETE (#{total_duration}s)"
      log.call "  Races merged:   #{result[:stats][:races_merged]}"
      log.call "  People merged:  #{result[:stats][:people_merged]}"
      log.call "  Measures merged: #{result[:stats][:measures_merged]}"
      if result[:removed_duplicates].any?
        log.call ""
        log.call "  Removed duplicates:"
        result[:removed_duplicates].each do |d|
          log.call "    [#{d['type']}] \"#{d['duplicate']}\" → \"#{d['survivor']}\" (#{d['reason']})"
        end
      end
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end

  desc "[DEPRECATED] Use election_data:discover instead"
  task sync: :environment do
    puts "WARNING: election_data:sync is deprecated. Use election_data:discover instead."
    Rake::Task["election_data:discover"].invoke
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
    puts "  Races:           #{Race.count} (#{Race.verified.count} verified, #{Race.pending_review.count} pending)"
    puts "  Candidacies:     #{Candidacy.count}"
    puts "  Ballot measures: #{BallotMeasure.count} (#{BallotMeasure.verified.count} verified, #{BallotMeasure.pending_review.count} pending)"
    puts "  Persons:         #{Person.count}"
    puts "  Incumbents:      #{Incumbent.count}"
    puts "  Jurisdictions:   #{Jurisdiction.count}"
    puts "  Districts:       #{District.count}"
    puts "  Discovery srcs:  #{DiscoverySource.count} (#{DiscoverySource.active.count} active)"

    # Last discovery run
    last_discovery = CronLog.where(task_key: "election-discovery").order(started_at: :desc).first
    puts ""
    puts "  ── Discovery ──"
    puts "  Last run: #{last_discovery&.started_at&.strftime('%Y-%m-%d %H:%M') || 'never'}"
    puts "  Status:   #{last_discovery&.status || 'n/a'}"
    puts "  Offices needing classification: #{Office.where(needs_classification: true).count}"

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

  desc "Monitor tracked races for candidate withdrawals and new entries via Exa news search"
  task monitor_changes: :environment do
    log_path = Rails.root.join("log/election_monitor_changes.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    election_id = ENV["ELECTION_ID"]

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ RACE CHANGE MONITOR"
      log.call "  Log file: #{log_path}"
      log.call "═" * 60

      election = election_id ? Election.find(election_id) : nil
      result = RaceChangeMonitorService.new(verbose: true).monitor!(election: election)

      total_duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ MONITOR COMPLETE (#{total_duration}s)"
      log.call "  Races checked: #{result[:races_checked]}"
      log.call "  Alerts created: #{result[:alerts_created]}"
      log.call "  Errors: #{result[:errors].size}"
      result[:errors].each { |e| log.call "    - Race #{e[:race_id]}: #{e[:error]}" }
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
