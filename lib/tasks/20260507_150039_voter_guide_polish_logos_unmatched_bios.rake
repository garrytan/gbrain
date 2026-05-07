# Voter-guide polish for the June 2026 California Primary — three fixes:
#
#   1. Logos: BAJC + Hindu United Vote both used Google's favicon proxy as
#      `logo_url`, which returns a tiny placeholder for *.unitedvote.net.
#      Switch to the real PNG logos hosted on the JBallot subdomains.
#
#   2. Recover 34 endorsements that the original scrape (PR #994)
#      misclassified as "out-of-scope" because the JBallot race name format
#      (e.g. "U.S. House California District 17") didn't match our DB format
#      ("U.S. House — California 17th Congressional District"). Candidate
#      names match exactly; race-name reformatting was the only blocker.
#
#   3. Strip the boilerplate "Limited public platform information available."
#      phrase from candidacy.bio and person.bio. 10 rows in election 136.
#
# Per the PR-990 convention: targeted, self-contained, idempotent, deletable.
# Git history is the audit trail. No service object, no tests.
#
# Usage:
#   bin/rails t20260507_150039_voter_guide_polish_logos_unmatched_bios:run
#   bin/rails "t20260507_150039_voter_guide_polish_logos_unmatched_bios:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260507_150039_voter_guide_polish_logos_unmatched_bios:run'
namespace :t20260507_150039_voter_guide_polish_logos_unmatched_bios do
  EXPECTED_ELECTION_ID = 136
  CANDIDATE_POSITIONS = %w[endorsed co-endorsed recommended supported opposed not-recommended].freeze
  BORING_BIO_PHRASE = / *Limited public platform information available\.?/.freeze

  # Real BAJC + Hindu logos (verified live: 128KB and 15KB PNG, both 200 OK).
  LOGOS = {
    "bajc"               => "https://bajc.unitedvote.net/images/bajc/logo.png",
    "hindu-united-vote"  => "https://hindu.unitedvote.net/images/bahindus/logo.png"
  }.freeze

  # 34 endorsement entries recovered from the BAJC + Hindu Out-of-scope sections
  # of PR #994. Format: [person_slug, org_slug, position].
  # Verified against live JBallot API (https://jballot-service-077965004dd8.herokuapp.com/{bajc,hindu}/getAllRaces)
  # on 2026-05-07.
  RECOVERED_ENDORSEMENTS = [
    # ── BAJC + Hindu shared (16 entries each) ──────────────────────────────
    ["sam-liccardo",     "bajc",              "endorsed"],
    ["sam-liccardo",     "hindu-united-vote", "endorsed"],
    ["scott-wiener",     "bajc",              "endorsed"],
    ["scott-wiener",     "hindu-united-vote", "endorsed"],
    ["shane-lewis",      "bajc",              "endorsed"],
    ["shane-lewis",      "hindu-united-vote", "endorsed"],
    ["jimmy-panetta",    "bajc",              "endorsed"],
    ["jimmy-panetta",    "hindu-united-vote", "endorsed"],
    ["kevin-mullin",     "bajc",              "endorsed"],
    ["kevin-mullin",     "hindu-united-vote", "endorsed"],
    ["ethan-agarwal",    "bajc",              "endorsed"],
    ["ethan-agarwal",    "hindu-united-vote", "endorsed"],
    ["ro-khanna",        "bajc",              "opposed"],
    ["ro-khanna",        "hindu-united-vote", "opposed"],
    ["rebecca-munson",   "bajc",              "endorsed"],
    ["rebecca-munson",   "hindu-united-vote", "endorsed"],
    ["susan-ellenberg",  "bajc",              "endorsed"],
    ["susan-ellenberg",  "hindu-united-vote", "endorsed"],
    ["genny-altwer",     "bajc",              "endorsed"],
    ["genny-altwer",     "hindu-united-vote", "endorsed"],
    ["ray-mueller",      "bajc",              "endorsed"],
    ["ray-mueller",      "hindu-united-vote", "endorsed"],
    ["noelia-corzo",     "bajc",              "opposed"],
    ["noelia-corzo",     "hindu-united-vote", "opposed"],
    ["nora-campos",      "bajc",              "endorsed"],
    ["nora-campos",      "hindu-united-vote", "endorsed"],
    ["peter-ortiz",      "bajc",              "opposed"],
    ["peter-ortiz",      "hindu-united-vote", "opposed"],
    ["brian-donnellan",  "bajc",              "endorsed"],
    ["brian-donnellan",  "hindu-united-vote", "endorsed"],
    ["bien-doan",        "bajc",              "endorsed"],
    ["bien-doan",        "hindu-united-vote", "endorsed"],

    # ── BAJC-only opposed in CA-11 (Wiener race) ────────────────────────────
    ["connie-chan",         "bajc", "opposed"],
    ["saikat-chakrabarti",  "bajc", "opposed"]
  ].freeze

  desc "Voter-guide polish: BAJC/Hindu logos + 34 recovered endorsements + bio phrase strip"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    puts "Voter-guide polish#{' (DRY RUN)' if dry_run}"
    election = Election.find(EXPECTED_ELECTION_ID)

    counts = Hash.new(0)
    errors = []

    ActiveRecord::Base.transaction do
      # ── 1. Logos ────────────────────────────────────────────────────────
      puts
      puts "── 1. Logos ──"
      LOGOS.each do |slug, url|
        org = Organization.find_by(slug: slug)
        unless org
          errors << "logos: org not found slug=#{slug}"
          next
        end
        if org.logo_url == url
          puts "  #{slug.ljust(20)} unchanged"
          counts[:logos_unchanged] += 1
        else
          puts "  #{slug.ljust(20)} #{org.logo_url} → #{url}"
          org.update!(logo_url: url) unless dry_run
          counts[:logos_updated] += 1
        end
      end

      # ── 2. Recover 34 missed endorsements ───────────────────────────────
      puts
      puts "── 2. Recovered endorsements ──"
      orgs_by_slug   = Organization.where(slug: RECOVERED_ENDORSEMENTS.map { |_, o, _| o }.uniq).index_by(&:slug)
      person_slugs   = RECOVERED_ENDORSEMENTS.map { |p, _, _| p }.uniq
      cand_by_pslug  = election.candidacies
        .joins(:person)
        .where(people: { slug: person_slugs })
        .each_with_object({}) { |c, h| h[c.person.slug] = c }

      RECOVERED_ENDORSEMENTS.each do |person_slug, org_slug, position|
        org = orgs_by_slug[org_slug]
        candidacy = cand_by_pslug[person_slug]

        if org.nil?
          errors << "org not found: slug=#{org_slug}"
          counts[:endorsements_skipped] += 1
          next
        end
        if candidacy.nil?
          errors << "candidate not found: slug=#{person_slug} (looked up in election #{election.id})"
          counts[:endorsements_skipped] += 1
          next
        end
        unless CANDIDATE_POSITIONS.include?(position)
          errors << "invalid position '#{position}' for #{person_slug}/#{org_slug}"
          counts[:endorsements_skipped] += 1
          next
        end

        entry = {
          "org_id"     => org.id,
          "org_name"   => org.name,
          "position"   => position,
          "source_url" => "https://#{org_slug == 'hindu-united-vote' ? 'hindu' : org_slug}.unitedvote.net/"
        }

        existing  = Array(candidacy.endorsements)
        already   = existing.find { |e| e["org_id"] == org.id }
        if already && already["position"] == position
          counts[:endorsements_unchanged] += 1
          next
        end

        if dry_run
          counts[already ? :endorsements_replaced : :endorsements_added] += 1
        else
          candidacy.with_lock do
            current = Array(candidacy.endorsements).reject { |e| e["org_id"] == org.id }
            candidacy.update!(endorsements: current + [entry])
          end
          counts[already ? :endorsements_replaced : :endorsements_added] += 1
        end
      end
      puts "  added=#{counts[:endorsements_added]} replaced=#{counts[:endorsements_replaced]} unchanged=#{counts[:endorsements_unchanged]} skipped=#{counts[:endorsements_skipped]}"

      # ── 3. Strip boilerplate phrase from bios ────────────────────────────
      puts
      puts "── 3. Boilerplate bio phrase strip ──"
      election.candidacies.includes(:person).find_each do |c|
        if c.bio.to_s.match?(BORING_BIO_PHRASE)
          new_bio = c.bio.gsub(BORING_BIO_PHRASE, "").strip
          c.update!(bio: new_bio) unless dry_run
          counts[:candidacy_bios_cleaned] += 1
        end
        if c.person.bio.to_s.match?(BORING_BIO_PHRASE)
          new_bio = c.person.bio.gsub(BORING_BIO_PHRASE, "").strip
          c.person.update!(bio: new_bio) unless dry_run
          counts[:person_bios_cleaned] += 1
        end
      end
      puts "  candidacy.bio cleaned=#{counts[:candidacy_bios_cleaned]} | person.bio cleaned=#{counts[:person_bios_cleaned]}"

      raise ActiveRecord::Rollback if dry_run
    end

    puts
    puts "── Totals ──"
    counts.each { |k, v| puts "  #{k.to_s.ljust(28)} #{v}" }

    if errors.any?
      puts
      puts "── Errors (#{errors.size}) ──"
      errors.each { |e| puts "  ! #{e}" }
      abort "ABORT: #{errors.size} error(s) above" unless dry_run
    end
  end
end
