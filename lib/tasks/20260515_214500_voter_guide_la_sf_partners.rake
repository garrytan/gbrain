# Adds five new/updated voter-guide partner orgs and their June 2026
# California Primary (election "June 2026 California Primary") endorsements:
#
#   1. Thrive LA          — moderate pro-LA PAC (exists; adds bio + logo +
#                           links website_url to their voter-guide page).
#   2. Vibrant LA         — pragmatic LA civic group (exists; bio + logo).
#                           No candidate slate published — partner card only.
#   3. Silicon Valley Biz PAC          — new; San Jose business PAC.
#   4. Eastern Neighborhoods Dem Club  — new; SF down-ballot club (ENDC).
#   5. Westside Family Democratic Club — new; SF westside club.
#
# Also repoints 21st Century Alliance website_url at their /candidates
# slate page (was the bare homepage), the same surface-the-slate fix we
# applied to Ed Lee Dems (#1019) and SF Realtors (#1019).
#
# Only candidates/measures that exist in election "June 2026 California
# Primary" are written; everything else is reported SKIPPED. AAA and 21CA
# endorsement rows are unchanged here — 21CA still only matches Stefani
# (already written by #1023) and every all-A AAA candidate is already
# covered by #1019; AAA's deliberate "no opposed entries" decision stands.
#
# Idempotent. Row-locked JSONB upsert; preserves every other org's
# endorsement on the same candidacy / measure.
#
# Usage:
#   bin/rails t20260515_214500_voter_guide_la_sf_partners:run
#   bin/rails "t20260515_214500_voter_guide_la_sf_partners:run[dry_run]"
#   fly ssh console -a garryslist -C 'bin/rails t20260515_214500_voter_guide_la_sf_partners:run'

namespace :t20260515_214500_voter_guide_la_sf_partners do
  ELECTION_NAME = "June 2026 California Primary"

  # ── Org upserts ───────────────────────────────────────────────────
  ORG_UPSERTS = [
    {
      slug: "thrive-la",
      name: "Thrive LA",
      description: "The moderate, pro-Los Angeles voice in city and county politics, endorsing strategically in primaries so accountable candidates advance.",
      mission_statement: "Elect viable, pragmatic leaders for a safer, more affordable, well-governed Los Angeles.",
      core_issues: %w[public_safety housing fiscal_responsibility homelessness],
      website_url: "https://www.thrivelosangeles.org/voter-guide",
      logo_url: "/partners/thrive-la.svg",
      accent_color: "#629EA3",
      region: "la_county",
      group_type: "pac",
      gl_affinity_score: 80
    },
    {
      slug: "vibrant-la",
      name: "Vibrant LA",
      description: "A grassroots network of Angelenos electing capable, non-partisan leaders to make Los Angeles safe, clean, and prosperous.",
      mission_statement: "Elect capable, non-partisan leaders committed to a safe, clean, and prosperous Los Angeles for all.",
      core_issues: %w[public_safety homelessness economic_development],
      website_url: "https://vibrantla.org",
      logo_url: "/partners/vibrant-la.png",
      accent_color: "#0A1F66",
      region: "la_county",
      group_type: "advocacy",
      gl_affinity_score: 75
    },
    {
      slug: "sv-biz-pac",
      name: "Silicon Valley Biz PAC",
      description: "A voice for Silicon Valley's employers and small businesses in San Jose city politics, backing results-focused candidates over ideology.",
      mission_statement: "Advocate for Silicon Valley businesses and elect results-focused, accountable leaders in San Jose.",
      core_issues: %w[public_safety economic_development homelessness fiscal_responsibility],
      website_url: "https://svbizpac.com/endorsements",
      logo_url: "/partners/sv-biz-pac.png",
      accent_color: "#1F2A44",
      region: "bay_area",
      group_type: "pac",
      gl_affinity_score: 70
    },
    {
      slug: "eastern-neighborhoods-democratic-club",
      name: "Eastern Neighborhoods Democratic Club",
      description: "San Francisco Democratic club driving voter engagement and a full researched down-ballot slate across the city's eastern neighborhoods.",
      mission_statement: "Build a robust, participatory democracy through voter engagement and informed down-ballot turnout.",
      core_issues: %w[public_safety housing civic_engagement],
      website_url: "https://www.sfendc.com/endorsements",
      logo_url: "/partners/eastern-neighborhoods-democratic-club.jpg",
      accent_color: "#2E2A6B",
      region: "sf",
      group_type: "party_club",
      gl_affinity_score: 70
    },
    {
      slug: "westside-family-democrats",
      name: "Westside Family Democratic Club",
      description: "Democratic club rooted in San Francisco's westside neighborhoods, organizing families around housing, homelessness, public safety, and government oversight.",
      mission_statement: "Organize San Francisco's westside families around housing, public safety, and accountable government.",
      core_issues: %w[housing homelessness public_safety],
      website_url: "https://westsidefamilysf.com/june-2026-endorsements-full",
      logo_url: "/partners/westside-family-democrats.png",
      accent_color: "#1B2A52",
      region: "sf",
      group_type: "party_club",
      gl_affinity_score: 70
    }
  ].freeze

  # 21CA: surface their slate by pointing the partner card at /candidates.
  TWENTYFIRST_CA_SLUG = "21st-century-alliance"
  TWENTYFIRST_CA_URL  = "https://www.21stcenturyalliance.org/candidates"

  # ── Candidacy endorsements (position: endorsed) ───────────────────
  # slugs verified to exist in election "June 2026 California Primary".
  CAND_ENDORSEMENTS = {
    "thrive-la" => {
      source_url: "https://www.thrivelosangeles.org/voter-guide",
      slugs: %w[matt-mahan fiona-ma malia-m-cohen eleni-kounalakis shirley-n-weber]
    },
    "sv-biz-pac" => {
      source_url: "https://svbizpac.com/endorsements",
      slugs: %w[genny-altwer bien-doan karen-martínez]
    },
    "eastern-neighborhoods-democratic-club" => {
      source_url: "https://www.sfendc.com/endorsements",
      slugs: %w[
        scott-wiener fiona-ma shirley-n-weber rob-bonta malia-m-cohen
        eleni-kounalakis patrick-wolff matt-haney catherine-stefani
        phil-kim phoebe-maffei
      ]
    },
    "westside-family-democrats" => {
      source_url: "https://westsidefamilysf.com/june-2026-endorsements-full",
      slugs: %w[
        alan-wong phil-kim phoebe-maffei matt-haney catherine-stefani
        patrick-wolff scott-wiener
      ]
    }
  }.freeze

  # ── Ballot-measure endorsements (position: yes / no) ──────────────
  PROP_A = "san-francisco-proposition-a-earthquake-safety-and-emergency-response-bond-535m"
  PROP_B = "san-francisco-proposition-b-lifetime-term-limits-for-mayor-and-supervisors"
  PROP_C = "san-francisco-proposition-c-decreases-to-business-taxes"
  PROP_D = "san-francisco-proposition-d-business-tax-increase-based-on-ceo-to-worker-pay-ratio"

  MEASURE_ENDORSEMENTS = {
    "eastern-neighborhoods-democratic-club" => {
      source_url: "https://www.sfendc.com/endorsements",
      positions: { PROP_A => "yes", PROP_C => "no", PROP_D => "no" }
    },
    "westside-family-democrats" => {
      source_url: "https://westsidefamilysf.com/june-2026-endorsements-full",
      positions: { PROP_A => "yes", PROP_B => "yes", PROP_C => "yes", PROP_D => "no" }
    }
  }.freeze

  desc "LA/SF voter-guide partners + June 2026 endorsements (idempotent)"
  task :run, [:mode] => :environment do |_, args|
    dry_run = args[:mode].to_s == "dry_run"
    puts "voter guide LA/SF partners#{' (DRY RUN)' if dry_run}"

    # ── 1. Organization upserts ─────────────────────────────────────
    orgs_by_slug = {}
    ORG_UPSERTS.each do |attrs|
      org = Organization.find_or_initialize_by(slug: attrs[:slug])
      org.assign_attributes(attrs.except(:core_issues))
      org.core_issues = attrs[:core_issues]
      new_record = org.new_record?

      if !org.changed? && !new_record
        puts "  #{attrs[:slug].ljust(38)} already at target — no change."
      elsif dry_run
        puts "  (would #{new_record ? 'create' : 'update'}) #{attrs[:slug]}"
        org.changes.each { |k, (o, n)| puts "      #{k}: #{o.inspect} → #{n.inspect}" }
      else
        org.save!
        puts "  #{new_record ? 'created' : 'updated'} #{attrs[:slug]} id=#{org.id}"
      end
      # Keep an id-bearing handle for endorsement writes (skip only when a
      # brand-new org would not exist yet in a dry run).
      orgs_by_slug[attrs[:slug]] = org unless dry_run && org.id.nil?
    end

    # ── 2. 21CA website_url → /candidates ───────────────────────────
    tca = Organization.find_by(slug: TWENTYFIRST_CA_SLUG)
    if tca.nil?
      puts "  ! #{TWENTYFIRST_CA_SLUG} not found — skipping URL update"
    elsif tca.website_url == TWENTYFIRST_CA_URL
      puts "  #{TWENTYFIRST_CA_SLUG} website_url already in sync — no change."
    else
      old = tca.website_url
      if dry_run
        puts "  (would update) #{TWENTYFIRST_CA_SLUG} website_url: #{old.inspect} → #{TWENTYFIRST_CA_URL.inspect}"
      else
        tca.update!(website_url: TWENTYFIRST_CA_URL)
        puts "  updated #{TWENTYFIRST_CA_SLUG} website_url → #{TWENTYFIRST_CA_URL}"
      end
    end

    election = Election.find_by(name: ELECTION_NAME)
    abort "  ! election '#{ELECTION_NAME}' not found" if election.nil?

    upsert = lambda do |record, org, position, source_url, label|
      entry = {
        "org_id"     => org.id,
        "org_name"   => org.name,
        "position"   => position,
        "source_url" => source_url
      }
      existing = Array(record.endorsements)
      if existing.any? { |x| x["org_id"] == org.id && x["position"] == position && x["source_url"] == source_url }
        puts "  #{label.ljust(46)} #{position.ljust(8)} already in sync."
        return :unchanged
      end
      target = existing.reject { |x| x["org_id"] == org.id } + [entry]
      if dry_run
        puts "  (would write) #{label.ljust(46)} #{position}"
      else
        record.with_lock { record.update!(endorsements: target) }
        puts "  wrote        #{label.ljust(46)} #{position}"
      end
      :written
    end

    # ── 3. Candidacy endorsements ───────────────────────────────────
    CAND_ENDORSEMENTS.each do |org_slug, cfg|
      org = orgs_by_slug[org_slug]
      if org.nil?
        puts "  (DRY RUN) skipping #{org_slug} candidacy endorsements — org would be created on real run"
        next
      end
      counts = Hash.new(0)
      cfg[:slugs].each do |slug|
        cand = election.candidacies.joins(:person).where("people.slug = ?", slug).first
        if cand.nil?
          puts "  ? #{slug.ljust(46)} SKIPPED — no candidacy in election #{election.id}"
          counts[:skipped] += 1
          next
        end
        counts[upsert.call(cand, org, "endorsed", cfg[:source_url], slug)] += 1
      end
      puts "  #{org_slug} candidacy counts: #{counts.inspect}\n\n"
    end

    # ── 4. Ballot-measure endorsements ──────────────────────────────
    MEASURE_ENDORSEMENTS.each do |org_slug, cfg|
      org = orgs_by_slug[org_slug]
      if org.nil?
        puts "  (DRY RUN) skipping #{org_slug} measure endorsements — org would be created on real run"
        next
      end
      counts = Hash.new(0)
      cfg[:positions].each do |measure_slug, position|
        measure = election.ballot_measures.find_by(slug: measure_slug)
        if measure.nil?
          puts "  ? #{measure_slug.ljust(46)} SKIPPED — no measure in election #{election.id}"
          counts[:skipped] += 1
          next
        end
        counts[upsert.call(measure, org, position, cfg[:source_url], measure_slug)] += 1
      end
      puts "  #{org_slug} measure counts: #{counts.inspect}\n\n"
    end

    puts "done#{' (DRY RUN — no writes)' if dry_run}"
  end
end
