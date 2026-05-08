# Two small voter-guide data fixes for the June 2026 California Primary:
#
#   1. Drop the State Board of Equalization, District 2 race entirely
#      (Garry's List doesn't cover BoE; per-row noise on /elections).
#   2. Append "Endorsed by the SF Chronicle." to Patrick Wolff's and
#      Phoebe Maffei's candidacy bios.
#
# Idempotent. Self-heals if the BoE race is already gone or the SF
# Chronicle line is already present.
#
# Usage:
#   bin/rails t20260508_180813_voter_guide_boe_and_chronicle_bios:run
#   bin/rails "t20260508_180813_voter_guide_boe_and_chronicle_bios:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260508_180813_voter_guide_boe_and_chronicle_bios:run'

namespace :t20260508_180813_voter_guide_boe_and_chronicle_bios do
  CHRONICLE_LINE = "Endorsed by the SF Chronicle.".freeze

  desc "Drop BoE District 2 race + append SF Chronicle endorsement to Wolff/Maffei bios"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    election = Election.find_by(slug: "june-2026-ca-primary")
    abort "june-2026-ca-primary not found" if election.nil?

    puts "Voter-guide cleanup#{' (DRY RUN)' if dry_run}"
    puts "Election: id=#{election.id} #{election.name}"

    # ── 1. Drop BoE race ────────────────────────────────────────────────
    puts "\n── 1. Drop State Board of Equalization, District 2 ──"
    boe = election.races.where("name ILIKE ?", "%Board of Equalization%").first
    if boe.nil?
      puts "  (already gone — no BoE race in this election)"
    else
      n = boe.candidacies.count
      if dry_run
        puts "  (would destroy) race id=#{boe.id} name=#{boe.name.inspect} candidacies=#{n}"
      else
        boe.destroy!
        puts "  destroyed race id=#{boe.id} name=#{boe.name.inspect} (cascaded #{n} candidacies)"
      end
    end

    # ── 2. Append SF Chronicle line to Wolff + Maffei bios ──────────────
    puts "\n── 2. SF Chronicle bio note (Wolff, Maffei) ──"
    %w[Patrick\ Wolff Phoebe\ Maffei].each do |full_name|
      cand = election.candidacies.joins(:person).where("people.name = ?", full_name).first
      if cand.nil?
        puts "  ! #{full_name}: candidacy not found — skipped"
        next
      end

      bio = cand.bio.to_s
      if bio.include?(CHRONICLE_LINE)
        puts "  #{full_name.ljust(20)} (already has SF Chronicle line)"
        next
      end

      sep = bio.empty? ? "" : (bio.end_with?(" ", "\n") ? "" : " ")
      new_bio = "#{bio}#{sep}#{CHRONICLE_LINE}"

      if dry_run
        puts "  (would update) #{full_name.ljust(20)} bio +#{(new_bio.length - bio.length)} chars"
      else
        cand.update!(bio: new_bio)
        puts "  updated #{full_name.ljust(20)} bio +#{(new_bio.length - bio.length)} chars"
      end
    end

    puts "\nDone."
  end
end
