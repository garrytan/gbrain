# Two voter-guide corrections from BAJC and a fact-check of Diane Papan's bio:
#
#   1. Rename the BAJC partner organization to "BAJC-Action"
#      (Bay Area Jewish Coalition - Action). The logo grid caption on
#      /elections and the methodology header both read from
#      Organization#name, so updating the DB record updates both.
#   2. Drop the AB 715 line from the "Why Garry's List supports BAJC-Action"
#      bullets — that work belongs to BAJC (501(c)(3)), not BAJC-Action
#      (501(c)(4)). This change is in the elections_helper source; this
#      task is only for the DB rename.
#   3. Fix Diane Papan's bio: her father Lou Papan was Assembly Majority
#      Leader, not Speaker. Replace "former Speaker Lou Papan" with
#      "former Assembly Majority Leader Lou Papan".
#
# Idempotent. Self-heals if the rename or bio fix is already in place.
#
# Usage:
#   bin/rails t20260511_110406_bajc_action_rename_and_papan_bio:run
#   bin/rails "t20260511_110406_bajc_action_rename_and_papan_bio:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260511_110406_bajc_action_rename_and_papan_bio:run'

namespace :t20260511_110406_bajc_action_rename_and_papan_bio do
  BAJC_SLUG = "bajc".freeze
  BAJC_NEW_NAME = "BAJC-Action".freeze
  BAJC_NEW_DESC = "Bay Area Jewish Coalition - Action. Bipartisan grassroots org founded after October 7, 2023. Combats antisemitism through civic engagement.".freeze

  PAPAN_OLD = "former Speaker Lou Papan".freeze
  PAPAN_NEW = "former Assembly Majority Leader Lou Papan".freeze

  desc "Rename BAJC → BAJC-Action and fix Diane Papan bio"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    puts "Voter-guide corrections#{' (DRY RUN)' if dry_run}"

    # ── 1. BAJC → BAJC-Action ───────────────────────────────────────────
    puts "\n── 1. Rename BAJC → BAJC-Action ──"
    org = Organization.find_by(slug: BAJC_SLUG)
    if org.nil?
      puts "  ! Organization slug=#{BAJC_SLUG} not found — skipped"
    elsif org.name == BAJC_NEW_NAME && org.description == BAJC_NEW_DESC
      puts "  (already at #{BAJC_NEW_NAME.inspect} — no changes)"
    else
      changes = { name: [org.name, BAJC_NEW_NAME], description: [org.description, BAJC_NEW_DESC] }
        .reject { |_, (a, b)| a == b }
      if dry_run
        changes.each { |k, (a, b)| puts "  (would update) #{k}: #{a.inspect} → #{b.inspect}" }
      else
        org.update!(name: BAJC_NEW_NAME, description: BAJC_NEW_DESC)
        changes.each { |k, (a, b)| puts "  updated #{k}: #{a.inspect} → #{b.inspect}" }
      end
    end

    # ── 2. Diane Papan bio ─────────────────────────────────────────────
    puts "\n── 2. Diane Papan bio (Speaker → Assembly Majority Leader) ──"
    election = Election.find_by(slug: "june-2026-ca-primary")
    if election.nil?
      puts "  ! june-2026-ca-primary election not found — skipped"
    else
      cand = election.candidacies.joins(:person).where("people.name = ?", "Diane Papan").first
      if cand.nil?
        puts "  ! Diane Papan candidacy not found — skipped"
      elsif !cand.bio.to_s.include?(PAPAN_OLD)
        if cand.bio.to_s.include?(PAPAN_NEW)
          puts "  (already fixed — no changes)"
        else
          puts "  ! bio does not contain expected #{PAPAN_OLD.inspect} — skipped (manual review needed)"
        end
      else
        new_bio = cand.bio.sub(PAPAN_OLD, PAPAN_NEW)
        if dry_run
          puts "  (would update) Diane Papan bio: replace #{PAPAN_OLD.inspect} → #{PAPAN_NEW.inspect}"
        else
          cand.update!(bio: new_bio)
          puts "  updated Diane Papan bio: replaced #{PAPAN_OLD.inspect} → #{PAPAN_NEW.inspect}"
        end
      end
    end

    puts "\nDone."
  end
end
