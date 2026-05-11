# Three small voter-guide corrections for the June 2026 California Primary:
#
#   1. Replace the favicon-proxy Bay Area Council logo with the real
#      wordmark + bridge mark (public/partners/bay-area-council.png).
#   2. Add Govern For California "no" position to SF Proposition D
#      (CEO-to-worker pay ratio business tax). GFC opposes Prop D.
#   3. Sync the BAJC-Action Organization description to match the new
#      methodology-page copy ("Bay Area Jewish Coalition Action."
#      no inner dash, "grassroots group" not "grassroots org").
#
# Idempotent. Row-locked update for the ballot-measure JSONB so we don't
# clobber the other partner orgs already attached to Prop D.
#
# Usage:
#   bin/rails t20260511_200500_bac_logo_and_gfc_opposes_prop_d:run
#   bin/rails "t20260511_200500_bac_logo_and_gfc_opposes_prop_d:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260511_200500_bac_logo_and_gfc_opposes_prop_d:run'

namespace :t20260511_200500_bac_logo_and_gfc_opposes_prop_d do
  BAC_SLUG        = "bay-area-council"
  BAC_LOGO_URL    = "/partners/bay-area-council.png"
  GFC_SLUG        = "govern-for-california"
  PROP_D_SLUG     = "san-francisco-proposition-d-business-tax-increase-based-on-ceo-to-worker-pay-ratio"
  ELECTION_NAME   = "June 2026 California Primary"
  GFC_SOURCE_URL  = "https://www.governforcalifornia.org/"
  BAJC_SLUG       = "bajc"
  BAJC_DESCRIPTION = "Bay Area Jewish Coalition Action. Bipartisan grassroots group founded after October 7, 2023. Combats antisemitism through civic engagement."

  desc "BAC logo swap + GFC no-on-Prop-D (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    puts "BAC logo + GFC opposes Prop D#{' (DRY RUN)' if dry_run}"

    # ── 1. Bay Area Council logo ────────────────────────────────────
    bac = Organization.find_by(slug: BAC_SLUG)
    if bac.nil?
      puts "  ! Organization slug=#{BAC_SLUG} not found — skipping logo update"
    elsif bac.logo_url == BAC_LOGO_URL
      puts "  bay-area-council logo already #{BAC_LOGO_URL} — no change."
    else
      old = bac.logo_url
      if dry_run
        puts "  (would update) bay-area-council logo_url: #{old.inspect} → #{BAC_LOGO_URL.inspect}"
      else
        bac.update!(logo_url: BAC_LOGO_URL)
        puts "  updated bay-area-council logo_url: #{old.inspect} → #{BAC_LOGO_URL.inspect}"
      end
    end

    # ── 1b. BAJC description copy sync ──────────────────────────────
    bajc = Organization.find_by(slug: BAJC_SLUG)
    if bajc.nil?
      puts "  ! Organization slug=#{BAJC_SLUG} not found — skipping description update"
    elsif bajc.description == BAJC_DESCRIPTION
      puts "  bajc description already in sync — no change."
    else
      old = bajc.description
      if dry_run
        puts "  (would update) bajc description: #{old.inspect} → #{BAJC_DESCRIPTION.inspect}"
      else
        bajc.update!(description: BAJC_DESCRIPTION)
        puts "  updated bajc description."
      end
    end

    # ── 2. GFC no on SF Prop D ──────────────────────────────────────
    election = Election.find_by(name: ELECTION_NAME)
    if election.nil?
      abort "  ! election '#{ELECTION_NAME}' not found"
    end

    gfc = Organization.find_by(slug: GFC_SLUG)
    if gfc.nil?
      abort "  ! Organization slug=#{GFC_SLUG} not found — run prior GFC seed rake first"
    end

    measure = election.ballot_measures.find_by(slug: PROP_D_SLUG)
    if measure.nil?
      abort "  ! ballot_measure slug=#{PROP_D_SLUG} not found in election #{election.id}"
    end

    entry = {
      "org_id"     => gfc.id,
      "org_name"   => gfc.name,
      "position"   => "no",
      "source_url" => GFC_SOURCE_URL
    }

    existing = Array(measure.endorsements)
    already = existing.any? { |x| x["org_id"] == gfc.id && x["position"] == "no" && x["source_url"] == GFC_SOURCE_URL }

    if already
      puts "  govern-for-california already opposes Prop D — no change."
    else
      target = existing.reject { |x| x["org_id"] == gfc.id } + [entry]
      if dry_run
        puts "  (would write) govern-for-california → no on Prop D"
      else
        measure.with_lock { measure.update!(endorsements: target) }
        puts "  wrote govern-for-california → no on Prop D"
      end
    end
  end
end
