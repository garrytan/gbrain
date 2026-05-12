# Three voter-guide updates for the June 2026 California Primary:
#
#   1. SF Realtors partner card: link to my.sfrealtors.com/ (the new
#      voter-guide subdomain) instead of sfarcommittees.com.
#
#   2. Association for the Advancement of Asians (AAA): seed as a new
#      voter-guide partner with self-hosted logo at
#      /partners/advancing-asians.png. AAA publishes data-driven
#      Accountability Report Cards grading candidates on Public Safety,
#      Public Education, and Economic Development.
#
#   3. AAA endorsements scraped from advancingasians.org/reports.html.
#      Mapping: candidates with all A or A- grades → endorsed. AAA publishes
#      report cards rather than endorsements, so we surface only the
#      unambiguous "all-A" signal as a positive; anything mixed or worse is
#      omitted (no opposed entries for AAA). Row-locked JSONB upsert;
#      preserves every other org's endorsement on the same candidacy.
#
# Idempotent — re-runs are a no-op once the DB matches.
#
# Usage:
#   bin/rails t20260512_181500_voter_guide_realtors_aaa_partner:run
#   bin/rails "t20260512_181500_voter_guide_realtors_aaa_partner:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260512_181500_voter_guide_realtors_aaa_partner:run'

namespace :t20260512_181500_voter_guide_realtors_aaa_partner do
  ELECTION_NAME_AAA = "June 2026 California Primary"

  REALTORS_SLUG    = "realtors-sf"
  REALTORS_URL     = "https://my.sfrealtors.com/"

  AAA_SLUG         = "advancing-asians"
  AAA_SOURCE_URL   = "https://www.advancingasians.org/reports.html"
  AAA_ATTRS        = {
    name: "Association for the Advancement of Asians",
    description: "Civic engagement group that issues data-driven Accountability Report Cards grading California candidates on Public Safety, Public Education, and Economic Development.",
    mission_statement: "Hold elected officials accountable through transparent grading on the issues that matter most to AAPI communities.",
    core_issues: %w[public_safety public_education economic_development],
    website_url: "https://www.advancingasians.org/reports.html",
    logo_url: "/partners/advancing-asians.png",
    accent_color: "#1E3A8A",
    region: "bay_area",
    group_type: "advocacy",
    gl_affinity_score: 70
  }.freeze

  AAA_ENDORSED = %w[
    matt-mahan
    antonio-villaraigosa
    fiona-ma
    rob-bonta
    shirley-n-weber
    eleni-kounalakis
    matt-haney
    catherine-stefani
    marie-hurabiell
    scott-wiener
    stephen-sherrill
    alan-wong
  ].freeze

  desc "SF Realtors URL + AAA partner + AAA endorsements (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    puts "voter guide updates#{' (DRY RUN)' if dry_run}"

    # ── 1. SF Realtors website_url ──────────────────────────────────
    sfr = Organization.find_by(slug: REALTORS_SLUG)
    if sfr.nil?
      puts "  ! Organization slug=#{REALTORS_SLUG} not found — skipping URL update"
    elsif sfr.website_url == REALTORS_URL
      puts "  realtors-sf website_url already #{REALTORS_URL} — no change."
    else
      old = sfr.website_url
      if dry_run
        puts "  (would update) realtors-sf website_url: #{old.inspect} → #{REALTORS_URL.inspect}"
      else
        sfr.update!(website_url: REALTORS_URL)
        puts "  updated realtors-sf website_url: #{old.inspect} → #{REALTORS_URL.inspect}"
      end
    end

    # ── 2. AAA Organization upsert ──────────────────────────────────
    aaa = Organization.find_or_initialize_by(slug: AAA_SLUG)
    aaa.assign_attributes(AAA_ATTRS.except(:core_issues))
    aaa.core_issues = AAA_ATTRS[:core_issues]
    new_record = aaa.new_record?

    if !aaa.changed? && !new_record
      puts "  advancing-asians already at target — no changes."
    elsif dry_run
      puts "  (DRY RUN) would #{new_record ? 'create' : 'update'} advancing-asians:"
      aaa.changes.each { |k, (old, new)| puts "    #{k}: #{old.inspect} → #{new.inspect}" }
    else
      aaa.save!
      puts "  #{new_record ? 'created' : 'updated'} advancing-asians id=#{aaa.id}"
    end

    # ── 3. AAA endorsements on June 2026 candidacies ────────────────
    election = Election.find_by(name: ELECTION_NAME_AAA)
    if election.nil?
      abort "  ! election '#{ELECTION_NAME_AAA}' not found"
    end

    org_for_endorsements = dry_run && aaa.id.nil? ? nil : aaa
    if org_for_endorsements.nil?
      puts "  (DRY RUN) skipping endorsement upsert — AAA org would be created on real run"
    else
      counts = Hash.new(0)
      AAA_ENDORSED.map { |s| [s, "endorsed"] }.each do |slug, position|
        cand = election.candidacies.joins(:person).where("people.slug = ?", slug).first
        if cand.nil?
          puts "  ? #{slug.ljust(28)} SKIPPED — no candidacy in election #{election.id}"
          counts[:skipped] += 1
          next
        end

        entry = {
          "org_id"     => org_for_endorsements.id,
          "org_name"   => org_for_endorsements.name,
          "position"   => position,
          "source_url" => AAA_SOURCE_URL
        }

        existing = Array(cand.endorsements)
        if existing.any? { |x| x["org_id"] == org_for_endorsements.id && x["position"] == position && x["source_url"] == AAA_SOURCE_URL }
          puts "  #{slug.ljust(28)} #{position.ljust(8)} already in sync."
          counts[:unchanged] += 1
          next
        end

        target = existing.reject { |x| x["org_id"] == org_for_endorsements.id } + [entry]
        if dry_run
          puts "  (would write) #{slug.ljust(28)} #{position}"
        else
          cand.with_lock { cand.update!(endorsements: target) }
          puts "  wrote        #{slug.ljust(28)} #{position}"
        end
        counts[:written] += 1
      end

      puts "\nAAA endorsement counts: #{counts.inspect}"
    end
  end
end
