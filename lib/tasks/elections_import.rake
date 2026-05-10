# Manual injection of voter guide content from an external AI agent.
#
# The cron jobs that used to discover, enrich, scrape, and brief races have
# all been disabled in favor of this manual flow. See docs/ELECTION_DATA.md
# for the payload schema and full workflow.
#
# Usage:
#   bin/rails "elections:import[tmp/elections/june-2026-ca-primary.json]"
#   bin/rails "elections:import[tmp/elections/june-2026-ca-primary.json,dry_run]"
namespace :elections do
  desc "Import a manually-curated voter guide payload (JSON file)"
  task :import, [:path, :mode] => :environment do |_, args|
    path = args[:path]
    abort "Usage: rake \"elections:import[path/to/payload.json]\"" if path.blank?
    abort "File not found: #{path}" unless File.exist?(path)

    dry_run = args[:mode].to_s == "dry_run"
    payload = JSON.parse(File.read(path))

    puts "Importing #{path}#{' (DRY RUN)' if dry_run}"
    result = ElectionPayloadImporter.new(payload, dry_run: dry_run).import!
    puts result
  rescue ElectionPayloadImporter::ValidationError => e
    puts "Validation failed:"
    e.errors.each { |err| puts "  - #{err}" }
    abort
  rescue JSON::ParserError => e
    abort "Invalid JSON: #{e.message}"
  end

  # One-off backfill for /elections voter-guide partner logos.
  #
  # The /elections page renders a grid of partner-org logos (see
  # ElectionsHelper#voter_guide_partners). Several partners were broken in
  # prod and/or staging:
  #
  #   - calmatters: org never created.
  #   - 21st-century-alliance: row existed, logo_url + website_url nil.
  #   - realtors-sf: favicon URL pointed at sfarcommittees.com, which Google's
  #     favicon service has no real icon for (returned a generic globe).
  #     Switched to sfrealtors.com, which has a real favicon.
  #   - abundance-network: missing on staging entirely. Prod uses the static
  #     asset at /partners/abundance-network.jpeg — same target here.
  #   - hindu-united-vote: favicon URL returned a generic globe. Switched to
  #     the real logo PNG hosted at hindu.unitedvote.net.
  #
  # The "switch broken favicon URL → real asset" updates are conditional on
  # the row currently holding the known-bad URL. We don't clobber a manually
  # set logo.
  #
  # Run once per environment after this PR lands:
  #   bin/rails elections:backfill_voter_guide_partners
  #
  # Idempotent — safe to re-run.
  desc "One-off: backfill /elections partner-org logos (CalMatters, 21st Century Alliance, SF Realtors, Abundance Network, Hindu United Vote)"
  task backfill_voter_guide_partners: :environment do
    puts "Backfilling /elections voter-guide partner orgs"

    cal = Organization.find_or_initialize_by(slug: "calmatters")
    cal.name          ||= "CalMatters"
    cal.logo_url      = "https://www.google.com/s2/favicons?domain=calmatters.org&sz=128" if cal.logo_url.blank?
    cal.website_url   = "https://calmatters.org" if cal.website_url.blank?
    cal.description ||= "Nonprofit, nonpartisan California newsroom covering state policy, housing, education, and accountability journalism."
    cal.region        ||= "california"
    cal.group_type    ||= "nonprofit"
    cal.gl_affinity_score ||= 60
    if cal.new_record?
      cal.save!
      puts "  created  calmatters"
    elsif cal.changed?
      cal.save!
      puts "  updated  calmatters (#{(cal.previous_changes.keys - %w[updated_at]).join(', ')})"
    else
      puts "  unchanged calmatters"
    end

    alliance = Organization.find_by(slug: "21st-century-alliance")
    if alliance.nil?
      puts "  missing  21st-century-alliance (no row to backfill — skipping)"
    else
      changed = false
      if alliance.logo_url.blank?
        alliance.logo_url = "https://www.google.com/s2/favicons?domain=21stcenturyalliance.org&sz=128"
        changed = true
      end
      if alliance.website_url.blank?
        alliance.website_url = "https://www.21stcenturyalliance.org"
        changed = true
      end
      if changed
        alliance.save!
        puts "  updated  21st-century-alliance (logo_url, website_url)"
      else
        puts "  unchanged 21st-century-alliance"
      end
    end

    # SF Realtors — sfarcommittees.com favicon is a generic globe. sfrealtors.com
    # has a real one. Only swap if the row still holds the known-bad URL.
    bad_realtors  = "https://www.google.com/s2/favicons?domain=sfarcommittees.com&sz=128"
    good_realtors = "https://www.google.com/s2/favicons?domain=sfrealtors.com&sz=128"
    realtors = Organization.find_by(slug: "realtors-sf")
    if realtors.nil?
      puts "  missing  realtors-sf (no row — skipping)"
    elsif realtors.logo_url == bad_realtors
      realtors.update!(logo_url: good_realtors)
      puts "  updated  realtors-sf (logo_url → sfrealtors.com favicon)"
    else
      puts "  unchanged realtors-sf"
    end

    # Hindu United Vote — generic favicon. Real logo lives at hindu.unitedvote.net.
    bad_hindu  = "https://www.google.com/s2/favicons?domain=hindu.unitedvote.net&sz=128"
    good_hindu = "https://hindu.unitedvote.net/images/bahindus/logo.png"
    hindu = Organization.find_by(slug: "hindu-united-vote")
    if hindu.nil?
      puts "  missing  hindu-united-vote (no row — skipping)"
    elsif hindu.logo_url == bad_hindu
      hindu.update!(logo_url: good_hindu)
      puts "  updated  hindu-united-vote (logo_url → unitedvote.net real PNG)"
    else
      puts "  unchanged hindu-united-vote"
    end

    # Abundance Network — missing on staging entirely; some envs hold the
    # generic-globe favicon. Force to the static asset prod uses.
    bad_abund = "https://www.google.com/s2/favicons?domain=abundancenetwork.org&sz=128"
    good_abund = "/partners/abundance-network.jpeg"
    abund = Organization.find_or_initialize_by(slug: "abundance-network")
    abund.name             ||= "Abundance Network"
    if abund.logo_url.blank? || abund.logo_url == bad_abund
      abund.logo_url = good_abund
    end
    abund.website_url      ||= "https://abundancenetwork.org"
    abund.description      ||= "Statewide network electing pro-housing, pro-transit, pro-abundance candidates across California."
    abund.region           ||= "california"
    abund.group_type       ||= "advocacy"
    abund.gl_affinity_score ||= 75
    if abund.new_record?
      abund.save!
      puts "  created  abundance-network"
    elsif abund.changed?
      abund.save!
      puts "  updated  abundance-network (#{(abund.previous_changes.keys - %w[updated_at]).join(', ')})"
    else
      puts "  unchanged abundance-network"
    end

    # BAJC — bajc.unitedvote.net favicon is a generic globe. Real logo PNG
    # lives at the same domain.
    bad_bajc  = "https://www.google.com/s2/favicons?domain=bajc.unitedvote.net&sz=128"
    good_bajc = "https://bajc.unitedvote.net/images/bajc/logo.png"
    bajc = Organization.find_by(slug: "bajc")
    if bajc.nil?
      puts "  missing  bajc (no row — skipping)"
    elsif bajc.logo_url.blank? || bajc.logo_url == bad_bajc
      bajc.update!(logo_url: good_bajc)
      puts "  updated  bajc (logo_url → unitedvote.net real PNG)"
    else
      puts "  unchanged bajc"
    end

    # SPUR — switch to the static SVG asset (vector, full size). Prior
    # values were either nil or the tiny spur.org favicon.
    bad_spur_favicon = "https://www.google.com/s2/favicons?domain=spur.org&sz=128"
    good_spur = "/partners/spur.svg"
    spur = Organization.find_by(slug: "spur")
    if spur.nil?
      puts "  missing  spur (no row — skipping)"
    elsif spur.logo_url.blank? || spur.logo_url == bad_spur_favicon
      spur.update!(logo_url: good_spur)
      puts "  updated  spur (logo_url → /partners/spur.svg)"
    else
      puts "  unchanged spur"
    end

    # United Democratic Club — staging has a blank logo_url; prod uses the
    # static asset.
    udc = Organization.find_by(slug: "united-democratic-club")
    if udc.nil?
      puts "  missing  united-democratic-club (no row — skipping)"
    elsif udc.logo_url.blank?
      udc.update!(logo_url: "/partners/united-democratic-club.jpg")
      puts "  updated  united-democratic-club (logo_url)"
    else
      puts "  unchanged united-democratic-club"
    end

    # NorCal Forward Iranian Diaspora — missing on staging entirely; prod has
    # the row pointing at the static asset.
    norcal = Organization.find_or_initialize_by(slug: "norcal-forward-iranian-diaspora")
    norcal.name             ||= "NorCal Forward Iranian Diaspora"
    norcal.logo_url         = "/partners/norcal-forward-iranian-diaspora.jpg" if norcal.logo_url.blank?
    norcal.website_url      ||= "https://norcalforward.org/"
    norcal.description      ||= "NorCal Forward chapter for the Iranian diaspora — civic engagement and voter outreach."
    norcal.region           ||= "bay_area"
    norcal.group_type       ||= "advocacy"
    norcal.gl_affinity_score ||= 60
    if norcal.new_record?
      norcal.save!
      puts "  created  norcal-forward-iranian-diaspora"
    elsif norcal.changed?
      norcal.save!
      puts "  updated  norcal-forward-iranian-diaspora (#{(norcal.previous_changes.keys - %w[updated_at]).join(', ')})"
    else
      puts "  unchanged norcal-forward-iranian-diaspora"
    end

    puts "Done."
  end
end
