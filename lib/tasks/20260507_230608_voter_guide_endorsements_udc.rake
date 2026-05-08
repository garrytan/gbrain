# One-shot import of voter-guide endorsements for the United Democratic Club
# (UDC) for the June 2026 California Primary (election_id=136).
#
# Same convention as t20260507_122151_voter_guide_endorsements_bajc_hindu_spur:
# targeted, self-contained, idempotent, deletable. Markdown data file under
# lib/tasks/data/<this-task>/. UDC's endorsements page is a Wix-rendered
# JS page so the data was scraped via headless browser; the source URL is
# captured in each row.
#
# Usage:
#   bin/rails t20260507_230608_voter_guide_endorsements_udc:import
#   bin/rails "t20260507_230608_voter_guide_endorsements_udc:import[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260507_230608_voter_guide_endorsements_udc:import'
require "yaml"

namespace :t20260507_230608_voter_guide_endorsements_udc do
  desc "Import June 2026 voter-guide endorsements for the United Democratic Club (UDC) from markdown files"
  task :import, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"

    UdcImporter.ensure_udc_org!(dry_run: dry_run)

    files = Dir.glob(UdcImporter::DATA_DIR.join("*.md")).reject { |f| File.basename(f).start_with?("_") }.sort
    abort "No markdown files in #{UdcImporter::DATA_DIR}" if files.empty?

    puts "Importing #{files.size} file(s)#{' (DRY RUN)' if dry_run}"
    totals = Hash.new(0)

    files.each do |file|
      summary = UdcImporter.import_file(file, dry_run: dry_run)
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

    if totals[:row_errors] > 0
      abort "ABORT: #{totals[:row_errors]} row-level error(s). See per-file ! lines above."
    end
  end

  module UdcImporter
    DATA_DIR = Rails.root.join("lib/tasks/data/20260507_230608_voter_guide_endorsements_udc").freeze
    EXPECTED_ELECTION_ID = 136
    CANDIDATE_POSITIONS = %w[endorsed co-endorsed recommended supported opposed not-recommended].freeze
    MEASURE_POSITIONS   = %w[yes no neutral no-recommendation].freeze
    module_function

    # UDC is already in the seed pipeline (slug=united-democratic-club), but
    # if for any reason it's missing in prod we self-heal here so the rake
    # doesn't need a paired migration.
    def ensure_udc_org!(dry_run:)
      return if Organization.exists?(slug: "united-democratic-club")
      attrs = {
        slug: "united-democratic-club",
        name: "United Democratic Club",
        group_type: "advocacy",
        logo_url: "https://www.google.com/s2/favicons?domain=uniteddems.org&sz=128",
        website_url: "https://www.uniteddems.org",
        accent_color: "#1D4ED8"
      }
      if dry_run
        puts "  (would create) Organization slug=united-democratic-club"
      else
        Organization.create!(attrs)
        puts "  created Organization slug=united-democratic-club"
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

      candidate_rows = parse_table(body, /\AMatched\s*\(/)
      measure_rows   = parse_table(body, /\AMatched Measures\b/)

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

    def upsert_endorsement!(rec, org, position, source_url, dry_run:)
      entry = {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => position,
        "source_url" => source_url.presence
      }.compact

      return if dry_run

      rec.with_lock do
        existing = Array(rec.endorsements).reject { |e| e["org_id"] == org.id }
        rec.update!(endorsements: existing + [entry])
      end
    end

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
        next if cells.first =~ /\A:?-+:?\z/
        next if cells.first.empty?
        next if cells.first =~ /\A(person|measure)_slug\z/i
        next unless cells.first =~ /\A[a-z0-9][a-z0-9_-]*\z/i

        rows << { slug: cells.first, position: cells[3], source_url: cells[4] }
      end
      rows
    end
  end
end
