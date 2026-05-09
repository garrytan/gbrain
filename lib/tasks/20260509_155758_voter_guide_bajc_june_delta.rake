# Surgical BAJC endorsement deltas for the June 2026 California Primary
# (election_id=136). Unlike the original BAJC import rake (which is a
# whole-set replacer), this one only touches the named rows and leaves
# every other BAJC endorsement intact.
#
# ADD writes/overwrites a single BAJC entry on the candidacy.
# REMOVE strips this org's entry from the candidacy if present.
# SKIPPED rows (slug not found) are reported but not fatal — county
# candidates we haven't ingested yet need a separate import first.
#
# Idempotent. Row-locked.
#
# Usage:
#   bin/rails t20260509_155758_voter_guide_bajc_june_delta:run
#   bin/rails "t20260509_155758_voter_guide_bajc_june_delta:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260509_155758_voter_guide_bajc_june_delta:run'

namespace :t20260509_155758_voter_guide_bajc_june_delta do
  ELECTION_ID = 136
  ORG_SLUG    = "bajc"
  SOURCE_URL  = "https://bajc.unitedvote.net/".freeze
  CANDIDATE_POSITIONS = %w[endorsed co-endorsed recommended supported opposed not-recommended].freeze

  # [person_slug, position]
  ADD = [
    ["rob-bonta",         "endorsed"],
    ["malia-m-cohen",     "endorsed"],
    ["tom-steyer",        "opposed"],
    ["charles-hoelter",   "endorsed"],
    ["alex-lee",          "opposed"],         # confirmed correct in prod; idempotent re-write
    ["lateefah-simon",    "opposed"],         # not in DB yet — will be SKIPPED
    ["joseph-rubay",      "endorsed"],        # not in DB yet
    ["ken-carlson",       "endorsed"],        # not in DB yet (Contra Costa)
    ["jamin-pursell",     "endorsed"],        # not in DB yet (Contra Costa)
    ["ahmad-anderson",    "endorsed"],        # not in DB yet (Contra Costa)
    ["brandon-evans",     "endorsed"],        # not in DB yet (Contra Costa)
    ["cecilia-aguiar-curry", "endorsed"],     # not in DB yet (Sonoma)
    ["jackie-elward",     "opposed"],         # not in DB yet (Sonoma)
  ].freeze

  REMOVE = %w[
    josh-newman
    sean-dougherty
    lars-mapstead
  ].freeze

  desc "Apply BAJC June 2026 endorsement deltas (idempotent, surgical — only named rows)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    election = Election.find_by(id: ELECTION_ID)
    abort "election #{ELECTION_ID} not found" if election.nil?
    org = Organization.find_by(slug: ORG_SLUG)
    abort "Organization #{ORG_SLUG} not found" if org.nil?

    puts "BAJC delta#{' (DRY RUN)' if dry_run}"
    puts "election=#{election.id} (#{election.name})  org=#{org.slug}#id#{org.id}"

    counts = Hash.new(0)

    puts "\n── ADD ──"
    ADD.each do |slug, position|
      unless CANDIDATE_POSITIONS.include?(position)
        puts "  ! #{slug.ljust(28)} unknown position '#{position}'"
        counts[:errors] += 1
        next
      end

      cand = election.candidacies.joins(:person).where("people.slug = ?", slug).first
      if cand.nil?
        puts "  ? #{slug.ljust(28)} SKIPPED — no candidacy in election #{ELECTION_ID}"
        counts[:add_skipped] += 1
        next
      end

      entry = {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => position,
        "source_url" => SOURCE_URL
      }

      if dry_run
        existing = Array(cand.endorsements).find { |x| x["org_id"] == org.id }
        change = existing.nil? ? "(new)" : "(was #{existing['position']})"
        puts "  (would write) #{slug.ljust(28)} #{position} #{change}"
      else
        cand.with_lock do
          others = Array(cand.endorsements).reject { |x| x["org_id"] == org.id }
          cand.update!(endorsements: others + [entry])
        end
        puts "  wrote        #{slug.ljust(28)} #{position}"
      end
      counts[:add_written] += 1
    end

    puts "\n── REMOVE ──"
    REMOVE.each do |slug|
      cand = election.candidacies.joins(:person).where("people.slug = ?", slug).first
      if cand.nil?
        puts "  ? #{slug.ljust(28)} SKIPPED — no candidacy in election #{ELECTION_ID}"
        counts[:remove_skipped] += 1
        next
      end

      before = Array(cand.endorsements)
      after = before.reject { |x| x["org_id"] == org.id }
      if before.size == after.size
        puts "  -            #{slug.ljust(28)} no BAJC entry (already gone)"
        counts[:remove_noop] += 1
        next
      end

      if dry_run
        puts "  (would strip) #{slug.ljust(28)} BAJC entry"
      else
        cand.with_lock do
          others = Array(cand.endorsements).reject { |x| x["org_id"] == org.id }
          cand.update!(endorsements: others)
        end
        puts "  stripped     #{slug.ljust(28)}"
      end
      counts[:remove_done] += 1
    end

    puts "\nTotals: #{counts.inspect}"
    puts "(SKIPPED rows are county candidates not yet ingested into election #{ELECTION_ID}.)" if counts[:add_skipped] > 0
  end
end
