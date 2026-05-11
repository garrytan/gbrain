# Adds U.S. House — California 14th Congressional District (CA-14) to the
# June 2026 California Primary (election 136), researches endorsements from
# our voter-guide partner orgs, and seeds Govern For California as a new
# partner. /elections and garrysguide.org share the same Rails backend, so
# this single run updates both surfaces.
#
# What this task does:
#
#   1. Invokes the existing CA-14 race-and-candidates seeder
#      (t20260509_161939_voter_guide_add_ca14_house_race) so the race +
#      9 candidacies exist before we attach endorsements.
#
#   2. Upserts endorsements on candidacies for orgs that DID endorse in
#      CA-14, based on a sweep of our partner orgs' published guides:
#
#        BAJC (Bay Area Jewish Coalition)         → Rakhi Israni Singh
#        Hindu United Vote                        → Rakhi Israni Singh
#
#      Source: lib/tasks/data/20260507_122151_voter_guide_endorsements_bajc_hindu_spur/
#      No other partner org (SPUR, YIMBY CA, Abundance Network, Bay Area
#      Council, Ed Lee Dem Club, UDC, ConnectedSF, 21st Century Alliance,
#      SF Realtors, NorCal Forward, New CA Coalition, CalMatters) has
#      published a CA-14 endorsement for the June 2026 primary as of
#      2026-05-11. KQED's voter guide lists no partner-org endorsements
#      either; only individual elected-official endorsements.
#
#   3. Upserts the Govern For California Organization row so it appears
#      in the /elections partner logo grid. GFC is a political philanthropy
#      (David Crane) that does not publish its own endorsement guide, so
#      no candidacies are touched for GFC — it's a logo/affinity partner.
#      Logo is self-hosted at /partners/govern-for-california.jpg
#      (white-background render of the upper-left logo on
#      governforcalifornia.org — replaces the prior black-background
#      version that read poorly in the partner-grid white cards).
#
# Idempotent: re-runs are safe. The race/candidate add is idempotent (the
# upstream task uses find_or_initialize_by). The endorsement upsert strips
# any prior entry for the same (record, org) before re-appending, so the
# JSONB stays clean. The GFC org row is find_or_initialize_by(slug:).
#
# Usage:
#   bin/rails t20260511_105305_voter_guide_ca14_endorsements_and_gfc:run
#   bin/rails "t20260511_105305_voter_guide_ca14_endorsements_and_gfc:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260511_105305_voter_guide_ca14_endorsements_and_gfc:run'

namespace :t20260511_105305_voter_guide_ca14_endorsements_and_gfc do
  ELECTION_ID = 136

  # person.slug → expected via the slugify in the upstream race task.
  ENDORSEMENTS = [
    {
      org_slug: "bajc",
      person_slug: "rakhi-israni-singh",
      position: "endorsed",
      source_url: "https://bajc.unitedvote.net/elections/2026-06-02-california-primary"
    },
    {
      org_slug: "hindu-united-vote",
      person_slug: "rakhi-israni-singh",
      position: "endorsed",
      source_url: "https://hindu.unitedvote.net/elections/2026-06-02-california-primary"
    }
  ].freeze

  GFC_ATTRS = {
    name: "Govern For California",
    slug: "govern-for-california",
    description: "Political philanthropy founded by David Crane to counter special-interest influence on California's state and local governments. Supports aligned reform organizations and surfaces transparency on tax, budget, and ballot-measure proposals.",
    mission_statement: "Counter special interest influence and support like-minded organizations.",
    core_issues: %w[governance budget transparency],
    website_url: "https://www.governforcalifornia.org",
    logo_url: "/partners/govern-for-california.jpg",
    accent_color: "#F4B942",
    region: "california",
    group_type: "advocacy",
    gl_affinity_score: 70
  }.freeze

  desc "Add CA-14 to election 136, attach partner endorsements, seed Govern For California org"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    puts "CA-14 endorsements + GFC partner#{' (DRY RUN)' if dry_run}"
    puts "election_id=#{ELECTION_ID}"

    # ── 1. Ensure CA-14 race + candidates exist ─────────────────────
    upstream = "t20260509_161939_voter_guide_add_ca14_house_race:run"
    puts "\n[1/3] invoking #{upstream}"
    Rake::Task[upstream].invoke(dry_run ? "dry_run" : nil)

    election = Election.find(ELECTION_ID)
    race = election.races.find_by(slug: "us-house-california-14th-congressional-district")
    abort "CA-14 race not found after upstream task" if race.nil? && !dry_run

    # ── 2. Attach endorsements ──────────────────────────────────────
    puts "\n[2/3] endorsements"
    counts = Hash.new(0)
    ENDORSEMENTS.each do |e|
      org = Organization.find_by(slug: e[:org_slug])
      if org.nil?
        puts "  ! org slug=#{e[:org_slug]} not found — skipping"
        counts[:org_missing] += 1
        next
      end

      person = Person.find_by(slug: e[:person_slug])
      if person.nil?
        if dry_run
          puts "  (dry run) person slug=#{e[:person_slug]} not yet in DB — would be created by upstream task"
          counts[:would_endorse] += 1
        else
          puts "  ! person slug=#{e[:person_slug]} not found — skipping"
          counts[:person_missing] += 1
        end
        next
      end

      cand = race && race.candidacies.find_by(person_id: person.id)
      if cand.nil?
        puts "  ! candidacy not found for person=#{e[:person_slug]} race=#{race&.slug || 'nil'}"
        counts[:candidacy_missing] += 1
        next
      end

      entry = {
        "org_id" => org.id,
        "org_name" => org.name,
        "position" => e[:position],
        "source_url" => e[:source_url]
      }.compact

      existing = Array(cand.endorsements).reject { |x| x["org_id"] == org.id }
      target = existing + [entry]

      if Array(cand.endorsements).any? { |x| x["org_id"] == org.id && x["position"] == e[:position] && x["source_url"] == e[:source_url] }
        puts "  #{org.slug.ljust(18)} #{person.slug.ljust(28)} already endorsed — no change."
        counts[:unchanged] += 1
        next
      end

      if dry_run
        puts "  (would write) #{org.slug.ljust(18)} #{person.slug.ljust(28)} → #{e[:position]}"
        counts[:written] += 1
      else
        cand.with_lock { cand.update!(endorsements: target) }
        puts "  wrote        #{org.slug.ljust(18)} #{person.slug.ljust(28)} → #{e[:position]}"
        counts[:written] += 1
      end
    end

    # ── 3. Govern For California org ────────────────────────────────
    puts "\n[3/3] Govern For California organization"
    org = Organization.find_or_initialize_by(slug: GFC_ATTRS[:slug])
    org.assign_attributes(GFC_ATTRS.except(:core_issues))
    org.core_issues = GFC_ATTRS[:core_issues]
    new_record = org.new_record?

    if !org.changed? && !new_record
      puts "  govern-for-california already at target — no changes."
    elsif dry_run
      puts "  (DRY RUN) would #{new_record ? 'create' : 'update'} govern-for-california"
      org.changes.each { |k, (old, new)| puts "    #{k}: #{old.inspect} → #{new.inspect}" }
    else
      org.save!
      puts "  #{new_record ? 'created' : 'updated'} govern-for-california id=#{org.id}"
    end

    puts "\nEndorsement counts: #{counts.inspect}"
  end
end
