# Adds 21st Century Alliance (21CA) endorsements to the June 2026
# California Primary (election 136).
#
# Source: https://www.21stcenturyalliance.org/candidates (their "Results
# Network" page lists the candidates 21CA has chosen to back). 21CA's
# "2026 Priority Legislation" page is bill-focused, not candidate-focused,
# so we map only the candidate page.
#
# Of the 16 candidates on 21CA's Results Network at the time of this PR,
# only Catherine Stefani (AD-19, San Francisco) is in the June 2026
# candidacies we currently track. The rest (mostly LA, San Diego, Fresno,
# Long Beach, etc.) live in races we don't ingest. As more races land on
# /elections, future rakes can extend this list.
#
# Idempotent. Row-locked JSONB upsert; preserves every other org's
# endorsement on the same candidacy.
#
# Usage:
#   bin/rails t20260513_014900_voter_guide_21ca_endorsements:run
#   bin/rails "t20260513_014900_voter_guide_21ca_endorsements:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260513_014900_voter_guide_21ca_endorsements:run'

namespace :t20260513_014900_voter_guide_21ca_endorsements do
  ELECTION_NAME_21CA = "June 2026 California Primary"
  ORG_SLUG_21CA      = "21st-century-alliance"
  SOURCE_URL_21CA    = "https://www.21stcenturyalliance.org/candidates"

  ENDORSED_21CA = %w[
    catherine-stefani
  ].freeze

  desc "21st Century Alliance June 2026 endorsements (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    puts "21CA endorsements#{' (DRY RUN)' if dry_run}"

    election = Election.find_by(name: ELECTION_NAME_21CA)
    abort "  ! election '#{ELECTION_NAME_21CA}' not found" if election.nil?

    org = Organization.find_by(slug: ORG_SLUG_21CA)
    abort "  ! Organization slug=#{ORG_SLUG_21CA} not found" if org.nil?

    counts = Hash.new(0)
    ENDORSED_21CA.each do |slug|
      cand = election.candidacies.joins(:person).where("people.slug = ?", slug).first
      if cand.nil?
        puts "  ? #{slug.ljust(28)} SKIPPED — no candidacy in election #{election.id}"
        counts[:skipped] += 1
        next
      end

      entry = {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => "endorsed",
        "source_url" => SOURCE_URL_21CA
      }

      existing = Array(cand.endorsements)
      if existing.any? { |x| x["org_id"] == org.id && x["position"] == "endorsed" && x["source_url"] == SOURCE_URL_21CA }
        puts "  #{slug.ljust(28)} already in sync."
        counts[:unchanged] += 1
        next
      end

      target = existing.reject { |x| x["org_id"] == org.id } + [entry]
      if dry_run
        puts "  (would write) #{slug.ljust(28)} endorsed"
      else
        cand.with_lock { cand.update!(endorsements: target) }
        puts "  wrote        #{slug.ljust(28)} endorsed"
      end
      counts[:written] += 1
    end

    puts "\n21CA endorsement counts: #{counts.inspect}"
  end
end
