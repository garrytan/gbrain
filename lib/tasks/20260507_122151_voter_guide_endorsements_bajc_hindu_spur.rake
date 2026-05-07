# One-shot import of voter-guide endorsements for BAJC, Hindu United Vote,
# and SPUR for the June 2026 California Primary (election_id=136).
# Per the PR-990 convention, this rake is targeted, self-contained,
# idempotent, and deletable — no service object, no tests.
# Git history preserves the audit trail.
#
# Source: lib/tasks/data/20260507_122151_voter_guide_endorsements_bajc_hindu_spur/*.md
# Each file = one organization. YAML frontmatter (org_slug, election_id) +
# pipe-tables under "## Matched (...)" (candidates) and "## Matched Measures"
# (props). Rows are keyed by stable slugs (person_slug for candidates,
# measure_slug for measures), NOT by database id — so the same files work
# in dev/staging/prod regardless of auto-increment values.
#
# Behavior per file (each file = one row-locked transaction):
#   1. For each candidacy/measure listed in the file's table:
#        - Take a row lock, strip any existing entry from THIS org from
#          its `endorsements` jsonb, append the new entry. Other orgs'
#          entries on the same row are preserved.
#   2. For each candidacy/measure in the same election that is NOT in the
#      file: strip THIS org's entry if present (handles "endorser dropped X").
#   3. dry_run mode rolls each file's transaction back.
#
# Skipped files:
#   - Frontmatter `status: blocked` (e.g. site unreachable when scraping)
#   - Both matched tables empty (no scraped data — distinct from explicit
#     "remove all"). Treats no-data as no-op, not as wholesale removal.
#
# Hard guardrails:
#   - Every file MUST set `election_id: 136` (else aborts that file).
#   - Row position values MUST be in the allow-list (else row is skipped
#     and counted; rake exits non-zero if any row fails).
#
# Usage:
#   bin/rails t20260507_122151_voter_guide_endorsements_bajc_hindu_spur:import
#   bin/rails "t20260507_122151_voter_guide_endorsements_bajc_hindu_spur:import[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260507_122151_voter_guide_endorsements_bajc_hindu_spur:import'
require "yaml"

namespace :t20260507_122151_voter_guide_endorsements_bajc_hindu_spur do
  EXPECTED_ELECTION_ID = 136
  DATA_DIR = Rails.root.join("lib/tasks/data/20260507_122151_voter_guide_endorsements_bajc_hindu_spur").freeze
  CANDIDATE_POSITIONS = %w[endorsed co-endorsed recommended supported opposed not-recommended].freeze
  MEASURE_POSITIONS   = %w[yes no neutral no-recommendation].freeze

  desc "Import June 2026 voter-guide endorsements (BAJC, Hindu United Vote, SPUR, BAC, Realtors, Abundance Network) from markdown files"
  task :import, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    # abundance-network is in db/seeds/elections/endorsers.json but the
    # SeedEndorserOrganizations migration ran on prod before that entry
    # existed, so it never made it to prod. Self-heal here so the rake
    # is runnable on prod without a separate migration.
    Importer.ensure_abundance_network_org!(dry_run: dry_run)

    files = Dir.glob(Importer::DATA_DIR.join("*.md")).reject { |f| File.basename(f).start_with?("_") }.sort
    abort "No markdown files in #{Importer::DATA_DIR}" if files.empty?

    puts "Importing #{files.size} file(s)#{' (DRY RUN)' if dry_run}"
    totals = Hash.new(0)

    files.each do |file|
      summary = Importer.import_file(file, dry_run: dry_run)
      label = File.basename(file, ".md").ljust(28)
      if summary[:error]
        puts "  #{label} SKIPPED: #{summary[:error]}"
        totals[:files_skipped] += 1
      else
        puts "  #{label} org=#{summary[:org_slug]} written=#{summary[:written]} removed=#{summary[:removed]} skipped=#{summary[:skipped]}"
        %i[written removed skipped].each { |k| totals[k] += summary[k] }
        totals[:row_errors] += summary[:errors].size
      end
    end

    puts
    puts "Totals: written=#{totals[:written]} removed=#{totals[:removed]} skipped=#{totals[:skipped]} files_skipped=#{totals[:files_skipped]} row_errors=#{totals[:row_errors]}"

    # Loud failure: row-level mismatches must not be silent.
    if totals[:row_errors] > 0
      abort "ABORT: #{totals[:row_errors]} row-level error(s). See per-file ! lines above."
    end
  end

  # Helpers live in a module to avoid leaking method names onto Object.
  module Importer
    DATA_DIR = Rails.root.join("lib/tasks/data/20260507_122151_voter_guide_endorsements_bajc_hindu_spur").freeze
    module_function

    def ensure_abundance_network_org!(dry_run:)
      return if Organization.exists?(slug: "abundance-network")
      attrs = {
        slug: "abundance-network",
        name: "Abundance Network",
        group_type: "advocacy",
        logo_url: "https://www.google.com/s2/favicons?domain=abundancenetwork.org&sz=128",
        website_url: "https://abundancenetwork.org",
        accent_color: "#B45309"
      }
      if dry_run
        puts "  (would create) Organization slug=abundance-network"
      else
        Organization.create!(attrs)
        puts "  created Organization slug=abundance-network"
      end
    end

    def import_file(path, dry_run:)
      raw = File.read(path)
      return { error: "missing YAML frontmatter" } unless raw.start_with?("---\n")
      _, fm_yaml, body = raw.split(/^---\s*$/, 3)
      fm = YAML.safe_load(fm_yaml.to_s, permitted_classes: [Date, Time]) || {}

      return { error: "frontmatter.org_slug missing" }    if fm["org_slug"].blank?
      return { error: "frontmatter.election_id missing" } if fm["election_id"].blank?
      return { error: "status=blocked — skipping" }       if fm["status"].to_s == "blocked"
      unless fm["election_id"].to_i == EXPECTED_ELECTION_ID
        return { error: "election_id=#{fm['election_id']} mismatches expected #{EXPECTED_ELECTION_ID}" }
      end

      org = Organization.find_by(slug: fm["org_slug"])
      return { error: "organization not found by slug=#{fm['org_slug']}" } if org.nil?

      election = Election.find_by(id: fm["election_id"])
      return { error: "election #{fm['election_id']} not found" } if election.nil?

      candidate_rows = parse_table(body, /\AMatched\s*\(/)        # "## Matched (in our candidate list)"
      measure_rows   = parse_table(body, /\AMatched Measures\b/)  # "## Matched Measures (...)"

      # Skip stub files entirely (avoid wholesale removal when there's no data).
      if candidate_rows.empty? && measure_rows.empty?
        return { error: "no matched rows — treating as no-data, not 'remove all'" }
      end

      written = 0; removed = 0; skipped = 0; errs = []

      ActiveRecord::Base.transaction do
        w, r, s, e = apply_candidates!(election, org, candidate_rows, dry_run: dry_run)
        written += w; removed += r; skipped += s; errs.concat(e)
        w, r, s, e = apply_measures!(election, org, measure_rows, dry_run: dry_run)
        written += w; removed += r; skipped += s; errs.concat(e)

        raise ActiveRecord::Rollback if dry_run
      end

      errs.each { |msg| puts "    ! #{msg}" }
      { org_slug: org.slug, written: written, removed: removed, skipped: skipped, errors: errs }
    end

    # Resolve person_slug → candidacy in this election. Locked update.
    def apply_candidates!(election, org, rows, dry_run:)
      written = 0; removed = 0; skipped = 0; errors = []
      slugs = rows.map { |r| r[:slug] }.compact
      cand_by_slug = election.candidacies.joins(:person).where(people: { slug: slugs }).each_with_object({}) do |c, h|
        h[c.person.slug] = c
      end
      matched_ids = cand_by_slug.values.map(&:id)

      strip_stale!(election.candidacies, org, matched_ids, dry_run: dry_run) { |c| removed += 1 unless c.nil? }

      rows.each do |row|
        candidacy = cand_by_slug[row[:slug]]
        if candidacy.nil?
          errors << "candidate slug=#{row[:slug]} not in election #{election.id}"
          skipped += 1
          next
        end

        position = (row[:position].presence || "endorsed").downcase
        unless CANDIDATE_POSITIONS.include?(position)
          errors << "candidate slug=#{row[:slug]} unknown position '#{position}'"
          skipped += 1
          next
        end

        upsert_endorsement!(candidacy, org, position, row[:source_url], dry_run: dry_run)
        written += 1
      end

      [written, removed, skipped, errors]
    end

    # Resolve measure_slug → ballot_measure in this election. Locked update.
    def apply_measures!(election, org, rows, dry_run:)
      written = 0; removed = 0; skipped = 0; errors = []
      slugs = rows.map { |r| r[:slug] }.compact
      meas_by_slug = election.ballot_measures.where(slug: slugs).index_by(&:slug)
      matched_ids = meas_by_slug.values.map(&:id)

      strip_stale!(election.ballot_measures, org, matched_ids, dry_run: dry_run) { |m| removed += 1 unless m.nil? }

      rows.each do |row|
        measure = meas_by_slug[row[:slug]]
        if measure.nil?
          errors << "measure slug=#{row[:slug]} not in election #{election.id}"
          skipped += 1
          next
        end

        position = (row[:position].presence || "yes").downcase
        unless MEASURE_POSITIONS.include?(position)
          errors << "measure slug=#{row[:slug]} unknown position '#{position}'"
          skipped += 1
          next
        end

        upsert_endorsement!(measure, org, position, row[:source_url], dry_run: dry_run)
        written += 1
      end

      [written, removed, skipped, errors]
    end

    # Take a row lock; strip this org's entry; append the new entry.
    def upsert_endorsement!(rec, org, position, source_url, dry_run:)
      entry = {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => position,
        "source_url" => source_url.presence
      }.compact

      if dry_run
        # No lock needed; we're not writing.
        return
      end

      rec.with_lock do
        existing = Array(rec.endorsements).reject { |e| e["org_id"] == org.id }
        rec.update!(endorsements: existing + [entry])
      end
    end

    # Strip this org's entries from records in `scope` whose ids are NOT in `matched_ids`.
    def strip_stale!(scope, org, matched_ids, dry_run:)
      scope.where.not(id: matched_ids).find_each do |rec|
        before = Array(rec.endorsements)
        after = before.reject { |e| e["org_id"] == org.id }
        next if after.size == before.size

        if dry_run
          yield rec
        else
          rec.with_lock do
            current = Array(rec.endorsements).reject { |e| e["org_id"] == org.id }
            rec.update!(endorsements: current) if current.size != Array(rec.endorsements).size
          end
          yield rec
        end
      end
    end

    # Parse a markdown pipe-table whose section header matches `header_regex`.
    # Column 0 is a SLUG (string), col 3 = position, col 4 = source_url.
    def parse_table(body, header_regex)
      section = body.split(/^##\s+/).find { |s| s =~ header_regex }
      return [] if section.nil?

      rows = []
      section.each_line do |line|
        line = line.chomp
        next unless line.start_with?("|")
        cells = line.split("|").map(&:strip)
        cells.shift
        cells.pop if cells.last == ""
        next if cells.empty?
        next if cells.first =~ /\A:?-+:?\z/             # separator row
        next if cells.first.empty?
        next if cells.first =~ /\A(person|measure)_slug\z/i  # header text
        next unless cells.first =~ /\A[a-z0-9][a-z0-9_-]*\z/i # slug shape

        rows << { slug: cells.first, position: cells[3], source_url: cells[4] }
      end
      rows
    end
  end
end
