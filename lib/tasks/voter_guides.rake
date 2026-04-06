namespace :voter_guides do
  desc "Import endorsements from all orgs with voter guide URLs for an election"
  task :import, [:election_id] => :environment do |_t, args|
    election = Election.find(args[:election_id])
    orgs = Organization.with_voter_guides

    puts "═" * 60
    puts "▶ VOTER GUIDE IMPORT"
    puts "  Election: #{election.name} (#{election.date})"
    puts "  Orgs with guides: #{orgs.count}"
    puts "═" * 60

    orgs.find_each do |org|
      puts "\n── #{org.name} (#{org.voter_guide_urls.size} URLs) ──"

      service = VoterGuideScraperService.new(
        organization: org,
        election: election,
        verbose: true
      )
      result = service.scrape_and_store!

      puts "  Imported: #{result[:imported]}"
      puts "  Unmatched: #{result[:unmatched]}"
      if result[:unmatched_names].any?
        puts "  Unmatched names: #{result[:unmatched_names].join(', ')}"
      end
      if result[:errors].any?
        puts "  Errors: #{result[:errors].join(', ')}"
      end
    end

    puts "\n✓ IMPORT COMPLETE"
  end

  desc "Import endorsements from a single org for an election"
  task :import_org, [:election_id, :org_id] => :environment do |_t, args|
    election = Election.find(args[:election_id])
    org = Organization.find(args[:org_id])

    puts "▶ Importing #{org.name} endorsements for #{election.name}"

    service = VoterGuideScraperService.new(
      organization: org,
      election: election,
      verbose: true
    )
    result = service.scrape_and_store!

    puts "Imported: #{result[:imported]}"
    puts "Unmatched: #{result[:unmatched]}"
    if result[:unmatched_names].any?
      puts "Unmatched names: #{result[:unmatched_names].join(', ')}"
    end
    if result[:errors].any?
      puts "Errors: #{result[:errors].join(', ')}"
    end
  end

  desc "Generate AI race briefings for an election"
  task :generate_briefings, [:election_id] => :environment do |_t, args|
    election = Election.find(args[:election_id])
    force = ENV["FORCE"] == "1"

    puts "═" * 60
    puts "▶ RACE BRIEFING GENERATION"
    puts "  Election: #{election.name} (#{election.date})"
    puts "  Verified races: #{election.races.verified.count}"
    puts "  Force: #{force}"
    puts "═" * 60

    RaceBriefingJob.perform_now(election.id, force: force)

    puts "\n✓ BRIEFING GENERATION COMPLETE"
  end
end
