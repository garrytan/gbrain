# Seeds two new San Francisco voter-guide partner organizations into the
# June 2026 California Primary (election 136) and attaches every published
# endorsement each one made to the candidacies and ballot measures that
# already exist in our guide:
#
#   Chinese American Democratic Club (CADC)
#     Source: https://www.sfcadc.org/6_2_26_endorsements
#     SF's oldest Chinese American Democratic club (founded 1956). Publishes
#     a full ranked-choice slate across statewide, congressional, legislative
#     and local SF races.
#
#   Blueprint SF
#     Source: https://www.sfblueprint.org/blog/blueprint-sfs-june-2026-voter-guide
#     Pragmatism-over-ideology advocacy group, a project of Neighbors for a
#     Better San Francisco. Publishes a focused SF-only June 2026 guide.
#
# Scope (decided with Garry): attach endorsements RELATIVE TO OUR EXISTING
# CANDIDATES only. Every CADC and Blueprint SF endorsement maps onto a
# candidacy or measure already in election 136, so this task creates NO new
# races, people, or measures — it only seeds the two Organization rows and
# upserts endorsement entries on existing records.
#
# Positions: the /elections candidate row only renders chips for the
# "endorsed" and "opposed" positions, so every candidate endorsement is
# recorded as "endorsed"; ranked-choice ordering and joint ("or") guidance
# is preserved in the entry's `note` field. Measures use "yes" / "no".
#
# Idempotent. Transaction-wrapped; dry_run rolls back. The endorsement
# upsert is row-safe: it strips only the seeding org's prior entry on a
# record before re-appending, preserving every other org's endorsements.
#
# Usage:
#   bin/rails t20260521_210051_voter_guide_cadc_blueprint_sf:run
#   bin/rails "t20260521_210051_voter_guide_cadc_blueprint_sf:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260521_210051_voter_guide_cadc_blueprint_sf:run'

namespace :t20260521_210051_voter_guide_cadc_blueprint_sf do
  # Production election id for the June 2026 California Primary. Non-prod
  # databases restored from backup can carry a different id, so the task
  # falls back to looking the election up by name.
  ELECTION_ID   = 136
  ELECTION_NAME = "June 2026 California Primary".freeze

  CADC_SOURCE      = "https://www.sfcadc.org/6_2_26_endorsements".freeze
  BLUEPRINT_SOURCE = "https://www.sfblueprint.org/blog/blueprint-sfs-june-2026-voter-guide".freeze

  # Organization rows. `source_url` is not an Organization column — it's the
  # per-org endorsement-page URL used when writing endorsement entries below.
  ORGS = {
    "chinese-american-democratic-club" => {
      source_url: CADC_SOURCE,
      attrs: {
        name: "Chinese American Democratic Club",
        slug: "chinese-american-democratic-club",
        description: "Founded in 1956, the Chinese American Democratic Club is San Francisco's oldest Chinese American Democratic club, mobilizing AAPI voters and developing community leaders. It publishes a full ranked-choice endorsement slate for every San Francisco election, spanning statewide, congressional, legislative, and local races.",
        mission_statement: "Engage and empower the Chinese American community in San Francisco's civic and political life.",
        core_issues: %w[public_safety education representation],
        website_url: "https://www.sfcadc.org",
        logo_url: "/partners/chinese-american-democratic-club.jpg",
        accent_color: "#C8102E",
        region: "sf",
        group_type: "party_club",
        gl_affinity_score: 55,
        voter_guide_urls: [CADC_SOURCE],
        active: true
      }
    },
    "blueprint-sf" => {
      source_url: BLUEPRINT_SOURCE,
      attrs: {
        name: "Blueprint SF",
        slug: "blueprint-sf",
        description: "Blueprint is a grassroots community of San Franciscans who believe pragmatism and competence should come before ideology, advocating for a safe, well-run, and vibrant San Francisco. A project of Neighbors for a Better San Francisco, it organizes around public safety and recovery, good government, and neighborhood vibrancy.",
        mission_statement: "Advance a safe, well-run, and vibrant San Francisco where residents, families, and businesses can thrive.",
        core_issues: %w[public_safety governance housing],
        website_url: "https://www.sfblueprint.org",
        logo_url: "/partners/blueprint-sf.png",
        accent_color: "#1A56FF",
        region: "sf",
        group_type: "advocacy",
        gl_affinity_score: 80,
        voter_guide_urls: [BLUEPRINT_SOURCE],
        active: true
      }
    }
  }.freeze

  # Candidate endorsements: [org_slug, race_slug, person_slug, position, note]
  # position is always "endorsed" (the only candidate position the voter-guide
  # UI renders). RCV ordering / joint guidance lives in `note`.
  CANDIDATE_ENDORSEMENTS = [
    # ── Chinese American Democratic Club ──────────────────────────────
    ["chinese-american-democratic-club", "governor-of-california",                            "matt-mahan",       "endorsed", nil],
    ["chinese-american-democratic-club", "lieutenant-governor-of-california",                  "fiona-ma",         "endorsed", nil],
    ["chinese-american-democratic-club", "controller",                                        "malia-m-cohen",    "endorsed", nil],
    ["chinese-american-democratic-club", "attorney-general",                                  "rob-bonta",        "endorsed", nil],
    ["chinese-american-democratic-club", "insurance-commissioner",                            "patrick-wolff",    "endorsed", nil],
    ["chinese-american-democratic-club", "california-state-assembly-district-17",              "matt-haney",       "endorsed", nil],
    ["chinese-american-democratic-club", "california-state-assembly-district-19",              "catherine-stefani", "endorsed", nil],
    ["chinese-american-democratic-club", "us-house-california-11th-congressional-district",    "marie-hurabiell",  "endorsed", "Co-endorsed with Connie Chan"],
    ["chinese-american-democratic-club", "us-house-california-11th-congressional-district",    "connie-chan",      "endorsed", "Co-endorsed with Marie Hurabiell"],
    ["chinese-american-democratic-club", "us-house-california-15th-congressional-district",    "kevin-mullin",     "endorsed", nil],
    ["chinese-american-democratic-club", "san-francisco-superior-court-judge-seat-16",         "phoebe-maffei",    "endorsed", nil],
    ["chinese-american-democratic-club", "san-francisco-board-of-education-one-seat-special-election", "phil-kim",       "endorsed", "Co-endorsed with Virginia Cheung"],
    ["chinese-american-democratic-club", "san-francisco-board-of-education-one-seat-special-election", "virginia-cheung", "endorsed", "Co-endorsed with Phil Kim"],
    ["chinese-american-democratic-club", "san-francisco-board-of-supervisors-district-4-special-election", "albert-chow", "endorsed", "Ranked #1"],
    ["chinese-american-democratic-club", "san-francisco-board-of-supervisors-district-4-special-election", "alan-wong",   "endorsed", "Ranked #2"],
    ["chinese-american-democratic-club", "san-francisco-board-of-supervisors-district-4-special-election", "natalie-gee", "endorsed", "Ranked #3"],

    # ── Blueprint SF ──────────────────────────────────────────────────
    ["blueprint-sf", "san-francisco-board-of-education-one-seat-special-election", "phil-kim",       "endorsed", nil],
    ["blueprint-sf", "san-francisco-superior-court-judge-seat-16",                 "phoebe-maffei",  "endorsed", nil],
    ["blueprint-sf", "san-francisco-board-of-supervisors-district-2-special-election", "stephen-sherrill", "endorsed", "Co-endorsed with Lori Brooke (either order)"],
    ["blueprint-sf", "san-francisco-board-of-supervisors-district-2-special-election", "lori-brooke",      "endorsed", "Co-endorsed with Stephen Sherrill (either order)"],
    ["blueprint-sf", "san-francisco-board-of-supervisors-district-4-special-election", "alan-wong",   "endorsed", "Ranked #1"],
    ["blueprint-sf", "san-francisco-board-of-supervisors-district-4-special-election", "albert-chow", "endorsed", "Ranked #2"]
  ].freeze

  # Measure endorsements: [org_slug, measure_slug, position ("yes" | "no")]
  MEASURE_ENDORSEMENTS = [
    ["chinese-american-democratic-club", "san-francisco-proposition-a-earthquake-safety-and-emergency-response-bond-535m", "no"],
    ["chinese-american-democratic-club", "san-francisco-proposition-b-lifetime-term-limits-for-mayor-and-supervisors",     "no"],
    ["chinese-american-democratic-club", "san-francisco-proposition-c-decreases-to-business-taxes",                        "yes"],
    ["chinese-american-democratic-club", "san-francisco-proposition-d-business-tax-increase-based-on-ceo-to-worker-pay-ratio", "no"],

    ["blueprint-sf", "san-francisco-proposition-b-lifetime-term-limits-for-mayor-and-supervisors", "yes"],
    ["blueprint-sf", "san-francisco-proposition-c-decreases-to-business-taxes",                    "no"],
    ["blueprint-sf", "san-francisco-proposition-d-business-tax-increase-based-on-ceo-to-worker-pay-ratio", "no"]
  ].freeze

  desc "Seed CADC + Blueprint SF orgs and attach their endorsements to election 136 (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    election = Election.find_by(id: ELECTION_ID) || Election.find_by(name: ELECTION_NAME)
    abort "election #{ELECTION_ID} (#{ELECTION_NAME}) not found" if election.nil?

    puts "CADC + Blueprint SF voter-guide partners#{' (DRY RUN)' if dry_run}"
    puts "election=#{election.id} (#{election.name})"
    counts = Hash.new(0)

    # Strip the seeding org's prior entry on `record`, then append the new
    # one. Returns nil when the record is already at the target (no write).
    upsert = lambda do |record, org_id, org_name, position, source_url, note|
      entry = {
        "org_id" => org_id, "org_name" => org_name,
        "position" => position, "source_url" => source_url
      }
      entry["note"] = note if note.present?
      existing = Array(record.endorsements)
      if existing.any? { |x| x["org_id"] == org_id && x == entry }
        nil
      else
        existing.reject { |x| x["org_id"] == org_id } + [entry]
      end
    end

    ActiveRecord::Base.transaction do
      # ── 1. Organizations ───────────────────────────────────────────
      puts "\n[1/3] organizations"
      orgs_by_slug = {}
      ORGS.each do |slug, cfg|
        org = Organization.find_or_initialize_by(slug: slug)
        was_new = org.new_record?
        org.assign_attributes(cfg[:attrs].except(:core_issues))
        org.core_issues = cfg[:attrs][:core_issues]
        if org.changed? || was_new
          org.save!
          puts "  #{was_new ? 'created' : 'updated'} #{slug} id=#{org.id}"
          counts[was_new ? :org_created : :org_updated] += 1
        else
          puts "  unchanged #{slug} id=#{org.id}"
        end
        orgs_by_slug[slug] = org
      end

      # ── 2. Candidate endorsements ──────────────────────────────────
      puts "\n[2/3] candidate endorsements"
      CANDIDATE_ENDORSEMENTS.each do |org_slug, race_slug, person_slug, position, note|
        org    = orgs_by_slug[org_slug]
        race   = election.races.find_by(slug: race_slug)
        person = Person.find_by(slug: person_slug)
        if race.nil? || person.nil?
          puts "  ! missing #{race.nil? ? "race=#{race_slug}" : "person=#{person_slug}"} — skipping"
          counts[:cand_missing] += 1
          next
        end
        cand = race.candidacies.find_by(person_id: person.id)
        if cand.nil?
          puts "  ! candidacy not found person=#{person_slug} race=#{race_slug}"
          counts[:cand_missing] += 1
          next
        end

        target = upsert.call(cand, org.id, org.name, position, ORGS[org_slug][:source_url], note)
        if target.nil?
          puts "  = #{org_slug.ljust(33)} #{person_slug.ljust(20)} already endorsed"
          counts[:cand_unchanged] += 1
        elsif dry_run
          puts "  + #{org_slug.ljust(33)} #{person_slug.ljust(20)} → endorsed#{" (#{note})" if note}"
          counts[:cand_written] += 1
        else
          cand.with_lock { cand.update!(endorsements: target) }
          puts "  + #{org_slug.ljust(33)} #{person_slug.ljust(20)} → endorsed#{" (#{note})" if note}"
          counts[:cand_written] += 1
        end
      end

      # ── 3. Measure endorsements ────────────────────────────────────
      puts "\n[3/3] measure endorsements"
      MEASURE_ENDORSEMENTS.each do |org_slug, measure_slug, position|
        org     = orgs_by_slug[org_slug]
        measure = election.ballot_measures.find_by(slug: measure_slug)
        if measure.nil?
          puts "  ! missing measure=#{measure_slug} — skipping"
          counts[:measure_missing] += 1
          next
        end

        target = upsert.call(measure, org.id, org.name, position, ORGS[org_slug][:source_url], nil)
        if target.nil?
          puts "  = #{org_slug.ljust(33)} #{measure.identifier.ljust(8)} already #{position}"
          counts[:measure_unchanged] += 1
        elsif dry_run
          puts "  + #{org_slug.ljust(33)} #{measure.identifier.ljust(8)} → #{position}"
          counts[:measure_written] += 1
        else
          measure.with_lock { measure.update!(endorsements: target) }
          puts "  + #{org_slug.ljust(33)} #{measure.identifier.ljust(8)} → #{position}"
          counts[:measure_written] += 1
        end
      end

      raise ActiveRecord::Rollback if dry_run
    end

    puts "\nTotals: #{counts.inspect}"
    puts "(DRY RUN — rolled back, no writes)" if dry_run
  end
end
