require_relative "../../test/support/api_fixture_helpers" if File.exist?(File.expand_path("../../test/support/api_fixture_helpers.rb", __dir__))

# Rake tasks for managing frozen election API fixtures.
#
# Usage:
#   bin/rails election_fixtures:check              # Compare live vs fixtures (read-only)
#   bin/rails election_fixtures:capture             # Capture fresh fixtures from live APIs
#   bin/rails election_fixtures:capture[ca_sos]     # Capture single source
#   bin/rails election_fixtures:capture[sf_elections]
#   bin/rails election_fixtures:capture[vote_smart]
#
namespace :election_fixtures do
  include ApiFixtureHelpers

  FIXTURE_DIR = Rails.root.join("test/fixtures/files/election_api")

  # ═══════════════════════════════════════════════════════
  # Check: Compare live API responses to stored fixtures
  # Read-only. Exit code 1 if drift detected.
  # ═══════════════════════════════════════════════════════
  desc "Compare live election API responses to stored fixtures (read-only)"
  task check: :environment do
    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}" }
    drift_found = false

    log.call "═" * 60
    log.call "▶ ELECTION FIXTURE CHECK (read-only)"
    log.call "═" * 60

    # ── CA SOS ──
    log.call ""
    log.call "▶ CA Secretary of State"
    log.call "─" * 60

    begin
      service = CaSosService.new
      raw_status = service.send(:http_get, "#{CaSosService::BASE_URL}/status")
      fixture_status = load_election_fixture("ca_sos/status.json")
      # Compare only the statewide entry structure (live has all 58 counties, fixture has 2)
      drift = schema_diff(fixture_status["statewide"], raw_status["statewide"])

      if drift.any?
        log.call "  ✗ [API CHANGE DETECTED] status:"
        drift.each { |d| log.call "      #{d}" }
        drift_found = true
      else
        log.call "  ✓ status: OK"
      end
    rescue => e
      log.call "  ✗ status: #{e.class}: #{e.message}"
      drift_found = true
    end

    # ── SF Elections SODA ──
    log.call ""
    log.call "▶ SF Elections SODA"
    log.call "─" * 60

    begin
      service = SfElectionsService.new
      raw_props = service.send(:http_get,
        "#{SfElectionsService::BASE_URL}/#{SfElectionsService::BALLOT_PROPS_DATASET}.json",
        params: { "$where" => "year='2024'", "$limit" => "3" })
      fixture_props = load_election_fixture("sf_elections/ballot_props_2024.json")
      drift = schema_diff(fixture_props, raw_props)

      if drift.any?
        log.call "  ✗ [API CHANGE DETECTED] ballot_props:"
        drift.each { |d| log.call "      #{d}" }
        drift_found = true
      else
        log.call "  ✓ ballot_props: OK"
      end
    rescue => e
      log.call "  ✗ ballot_props: #{e.class}: #{e.message}"
      drift_found = true
    end

    # ── Vote Smart ──
    log.call ""
    log.call "▶ Vote Smart"
    log.call "─" * 60

    api_key = Rails.application.credentials.dig(:vote_smart, :api_key)
    if api_key.blank?
      log.call "  ⊘ Skipped (no API key configured)"
    else
      begin
        service = VoteSmartService.new
        # Use raw http_get for schema comparison
        raw_bio = service.send(:http_get,
          "#{VoteSmartService::BASE_URL}/CandidateBio.getBio",
          params: { candidateId: 15723, key: api_key, o: "JSON" })
        fixture_bio = load_election_fixture("vote_smart/candidate_bio_15723.json")
        drift = schema_diff(fixture_bio, raw_bio)

        if drift.any?
          log.call "  ✗ [API CHANGE DETECTED] candidate_bio:"
          drift.each { |d| log.call "      #{d}" }
          drift_found = true
        else
          log.call "  ✓ candidate_bio: OK"
        end
      rescue => e
        log.call "  ✗ candidate_bio: #{e.class}: #{e.message}"
        drift_found = true
      end
    end

    log.call ""
    log.call "═" * 60
    if drift_found
      log.call "✗ DRIFT DETECTED -- fixtures need updating"
      log.call "  Run: bin/rails election_fixtures:capture"
      exit 1
    else
      log.call "✓ ALL FIXTURES MATCH LIVE APIs"
    end
    log.call "═" * 60
  end

  # ═══════════════════════════════════════════════════════
  # Capture: Fetch fresh responses and overwrite fixtures
  # ═══════════════════════════════════════════════════════
  desc "Capture fresh election API fixtures from live APIs"
  task :capture, [:source] => :environment do |_t, args|
    log = ->(msg) { puts "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}" }
    source = args[:source]

    log.call "═" * 60
    log.call "▶ ELECTION FIXTURE CAPTURE"
    log.call "═" * 60

    capture_ca_sos(log) if source.nil? || source == "ca_sos"
    capture_sf_elections(log) if source.nil? || source == "sf_elections"
    capture_vote_smart(log) if source.nil? || source == "vote_smart"

    log.call ""
    log.call "═" * 60
    log.call "✓ CAPTURE COMPLETE"
    log.call "═" * 60
  end
end

def capture_ca_sos(log)
  log.call ""
  log.call "▶ CA Secretary of State"
  log.call "─" * 60

  service = CaSosService.new

  capture_endpoint(log, "ca_sos/status.json",
    -> { service.send(:http_get, "#{CaSosService::BASE_URL}/status") },
    "GET /returns/status")

  capture_endpoint(log, "ca_sos/ballot_measures_2024.json",
    -> { service.send(:http_get, "#{CaSosService::BASE_URL}/ballot-measures") },
    "GET /returns/ballot-measures")

  capture_endpoint(log, "ca_sos/sf_measures_2024.json",
    -> { service.send(:http_get, "#{CaSosService::BASE_URL}/ballot-measures/county/san-francisco") },
    "GET /returns/ballot-measures/county/san-francisco")

  update_captured_md("ca_sos", log)
rescue => e
  log.call "  ✗ CA SOS capture failed: #{e.class}: #{e.message}"
end

def capture_sf_elections(log)
  log.call ""
  log.call "▶ SF Elections SODA"
  log.call "─" * 60

  service = SfElectionsService.new
  base = "#{SfElectionsService::BASE_URL}/#{SfElectionsService::BALLOT_PROPS_DATASET}.json"

  capture_endpoint(log, "sf_elections/ballot_props_2024.json",
    -> { service.send(:http_get, base, params: { "$where" => "year='2024'", "$limit" => "50" }) },
    "GET 88s2-6ua9.json?$where=year='2024'&$limit=50")

  update_captured_md("sf_elections", log)
rescue => e
  log.call "  ✗ SF Elections capture failed: #{e.class}: #{e.message}"
end

def capture_vote_smart(log)
  log.call ""
  log.call "▶ Vote Smart"
  log.call "─" * 60

  api_key = Rails.application.credentials.dig(:vote_smart, :api_key)
  if api_key.blank?
    log.call "  ⊘ Skipped (no API key configured)"
    return
  end

  service = VoteSmartService.new

  capture_endpoint(log, "vote_smart/candidate_bio_15723.json",
    -> { service.send(:http_get, "#{VoteSmartService::BASE_URL}/CandidateBio.getBio",
           params: { candidateId: 15723, key: api_key, o: "JSON" }) },
    "GET CandidateBio.getBio?candidateId=15723")

  capture_endpoint(log, "vote_smart/candidate_ratings_15723.json",
    -> { service.send(:http_get, "#{VoteSmartService::BASE_URL}/Rating.getCandidateRating",
           params: { candidateId: 15723, key: api_key, o: "JSON" }) },
    "GET Rating.getCandidateRating?candidateId=15723")

  update_captured_md("vote_smart", log)
rescue => e
  log.call "  ✗ Vote Smart capture failed: #{e.class}: #{e.message}"
end

def capture_endpoint(log, fixture_path, fetcher, description)
  full_path = Rails.root.join("test/fixtures/files/election_api", fixture_path)

  log.call "  → #{description}"
  data = fetcher.call

  old_size = File.exist?(full_path) ? File.size(full_path) : 0
  File.write(full_path, JSON.pretty_generate(data))
  new_size = File.size(full_path)

  if old_size == 0
    log.call "    ✓ Created #{fixture_path} (#{new_size} bytes)"
  elsif old_size == new_size
    log.call "    ✓ #{fixture_path} unchanged (#{new_size} bytes)"
  else
    log.call "    ✓ #{fixture_path} updated (#{old_size} → #{new_size} bytes)"
  end
rescue => e
  log.call "    ✗ Failed: #{e.class}: #{e.message}"
end

def update_captured_md(source, log)
  md_path = Rails.root.join("test/fixtures/files/election_api", source, "CAPTURED.md")
  return unless File.exist?(md_path)

  content = File.read(md_path)
  today = Date.current.iso8601

  # Update the "Date captured" line
  updated = content.sub(/\*\*Date captured:\*\*.*/, "**Date captured:** #{today} (auto-captured via `election_fixtures:capture`)")
  File.write(md_path, updated)
  log.call "  ✓ Updated CAPTURED.md (#{today})"
end
