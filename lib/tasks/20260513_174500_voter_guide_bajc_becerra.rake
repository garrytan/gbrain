# Adds BAJC-Action's endorsement of Xavier Becerra in the Governor's
# race to the June 2026 California Primary (election 136).
#
# Source: https://bajc.unitedvote.net/ (same source used for the rest of
# BAJC's June 2026 picks).
#
# Idempotent. Row-locked JSONB upsert; preserves every other org's
# endorsement on the same candidacy.
#
# Usage:
#   bin/rails t20260513_174500_voter_guide_bajc_becerra:run
#   bin/rails "t20260513_174500_voter_guide_bajc_becerra:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260513_174500_voter_guide_bajc_becerra:run'

namespace :t20260513_174500_voter_guide_bajc_becerra do
  ELECTION_NAME_BB = "June 2026 California Primary"
  ORG_SLUG_BB      = "bajc"
  PERSON_SLUG_BB   = "xavier-becerra"
  SOURCE_URL_BB    = "https://bajc.unitedvote.net/"

  desc "BAJC-Action → Xavier Becerra (Governor) endorsement (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    puts "BAJC → Becerra (Governor)#{' (DRY RUN)' if dry_run}"

    election = Election.find_by(name: ELECTION_NAME_BB)
    abort "  ! election '#{ELECTION_NAME_BB}' not found" if election.nil?

    org = Organization.find_by(slug: ORG_SLUG_BB)
    abort "  ! Organization slug=#{ORG_SLUG_BB} not found" if org.nil?

    cand = election.candidacies.joins(:person).where("people.slug = ?", PERSON_SLUG_BB).first
    abort "  ! candidacy for #{PERSON_SLUG_BB} not found in election #{election.id}" if cand.nil?

    entry = {
      "org_id"     => org.id,
      "org_name"   => org.name,
      "position"   => "endorsed",
      "source_url" => SOURCE_URL_BB
    }

    existing = Array(cand.endorsements)
    if existing.any? { |x| x["org_id"] == org.id && x["position"] == "endorsed" && x["source_url"] == SOURCE_URL_BB }
      puts "  #{PERSON_SLUG_BB} already endorsed by #{org.name} — no change."
      next
    end

    target = existing.reject { |x| x["org_id"] == org.id } + [entry]
    if dry_run
      puts "  (would write) #{PERSON_SLUG_BB} endorsed by #{org.name}"
    else
      cand.with_lock { cand.update!(endorsements: target) }
      puts "  wrote        #{PERSON_SLUG_BB} endorsed by #{org.name}"
    end
  end
end
