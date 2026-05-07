# One-shot data corrections for the June 2026 CA primary, applied 2026-05-07.
# Idempotent — re-run any time; each step is a no-op if state already matches.
#
#   fly ssh console -a garryslist-staging -C 'bin/rails voter_guide:corrections_2026_05_07'
#   fly ssh console -a garryslist          -C 'bin/rails voter_guide:corrections_2026_05_07'
#
# Source of truth for these edits is git history. Once both envs are caught up
# this file can be deleted in a follow-up cleanup PR.

namespace :voter_guide do
  desc "June 2026 CA primary: strip Mahan polling line, mark Swalwell withdrew, drop GrowSF endorsement chips"
  task corrections_2026_05_07: :environment do
    election = Election.find_by!(slug: "june-2026-ca-primary")

    # 1. Strip the trailing "polling in the single digits" sentence from Mahan's bio.
    mahan = Candidacy.joins(:person, :race)
                     .where(people: { slug: "matt-mahan" }, races: { slug: "governor-of-california" })
                     .first!
    polling_suffix = " Entered the race in late 2025 and is polling in the single digits as of May 2026."
    if mahan.bio.to_s.end_with?(polling_suffix)
      mahan.update!(bio: mahan.bio.delete_suffix(polling_suffix))
      puts "[corrections] Mahan polling line stripped"
    else
      puts "[corrections] Mahan bio already clean (no-op)"
    end

    # 2. Mark Swalwell withdrew=true in the governor's race (he dropped out).
    #    The voter-guide views filter `reject(&:withdrew)`, so he disappears
    #    from active listings but still shows in the per-race "Withdrew" footer.
    swalwell = Candidacy.joins(:person, :race)
                        .where(people: { slug: "eric-swalwell" }, races: { slug: "governor-of-california" })
                        .first!
    if swalwell.withdrew
      puts "[corrections] Swalwell already withdrawn (no-op)"
    else
      swalwell.update!(withdrew: true, withdrew_date: Date.parse("2026-05-07"))
      puts "[corrections] Swalwell marked withdrew=true"
    end

    # 3. Remove GrowSF endorsement chips from every candidacy in this election.
    #    GrowSF the Organization row stays — only the JSONB entries are stripped.
    growsf = Organization.find_by!(slug: "growsf")
    stripped_count = 0
    election.races.includes(:candidacies).each do |race|
      race.candidacies.each do |c|
        endorsements = c.endorsements.is_a?(Array) ? c.endorsements : []
        next if endorsements.empty?
        without_growsf = endorsements.reject { |e| e["org_id"] == growsf.id }
        next if without_growsf.size == endorsements.size
        c.update!(endorsements: without_growsf)
        stripped_count += 1
      end
    end
    puts "[corrections] GrowSF endorsement chips removed from #{stripped_count} candidacies"

    puts "Done."
  end
end
