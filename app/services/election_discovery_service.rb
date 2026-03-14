# Orchestrates election auto-discovery from 4 sources.
# Finds NEW races, candidates, and measures — flags them for admin review (verified: false).
#
# Parameterized by state from day 1 (defaults to CA).
#
# Usage:
#   ElectionDiscoveryService.new(verbose: true).discover!
#   ElectionDiscoveryService.new.discover!(year: 2026, states: ["CA"])
class ElectionDiscoveryService
  include VerboseLogging

  STATE_NAMES = { "CA" => "California" }.freeze

  def initialize(verbose: false)
    self.verbose_logging = verbose
  end

  def discover!(year: Date.current.year, states: ["CA"])
    @year = year
    @results = {
      stages: {},
      totals: { races: 0, candidates: 0, measures: 0 },
      errors: []
    }
    @change_log = []
    @previous_snapshot = build_snapshot

    states.each do |state|
      log "[ElectionDiscoveryService] Discovering #{state} elections for #{year}"

      indent do
        stage_vote_smart(state, year)
        stage_ballotpedia(state, year)
        stage_sf_elections(year) if state == "CA"
        stage_ca_sos if state == "CA"
      end
    end

    @results[:diff] = compute_diff(@previous_snapshot)
    @results[:change_log] = @change_log

    log "[ElectionDiscoveryService] Discovery complete: #{@results[:totals].inspect}"
    @results
  end

  private

  # ─── Stage 1: Vote Smart ───────────────────────────────────────────

  def stage_vote_smart(state, year)
    log "[Stage 1] Vote Smart — #{state} #{year}"
    stage_stats = { elections: 0, candidates: 0, measures: 0, status: "ok" }

    service = VoteSmartService.new
    unless service.configured?
      log "[Stage 1] Skipped (not configured)"
      @results[:stages][:vote_smart] = stage_stats.merge(status: "skipped", summary: "Not configured")
      return
    end

    # Fetch elections for this state/year
    elections = service.fetch_elections(state: state, year: year)
    log "[Stage 1] Found #{elections.size} elections"

    elections.each do |vs_election|
      stage_stats[:elections] += 1
      discover_vote_smart_election(service, vs_election, state, year, stage_stats)
    end

    # Fetch ballot measures — use general election date since measures appear on the general ballot
    measures = service.fetch_measures(state: state, year: year)
    log "[Stage 1] Found #{measures.size} ballot measures"
    general_date = elections.first&.dig(:general_date)
    election = find_or_create_election_for_date(general_date, year)

    measures.each do |m|
      import_vote_smart_measure(election, m, state, stage_stats)
    end

    record_discovery_source!(
      url: "https://app.votesmart-api.org/v1/elections/by-year-state?stateId=#{state}&year=#{year}",
      source_type: "vote_smart",
      metadata: { elections: elections.size, candidates: stage_stats[:candidates], measures: measures.size }
    )

    @results[:stages][:vote_smart] = stage_stats.merge(summary: "#{stage_stats[:elections]} elections, #{stage_stats[:candidates]} candidates, #{stage_stats[:measures]} measures")
    @results[:totals][:candidates] += stage_stats[:candidates]
    @results[:totals][:measures] += stage_stats[:measures]
  rescue VoteSmartService::VoteSmartAuthError => e
    log "[Stage 1] Auth error: #{e.message}"
    @results[:errors] << "Vote Smart auth failed: #{e.message}"
    @results[:stages][:vote_smart] = { status: "error", summary: "Auth failed", error: e.message }
  rescue => e
    handle_stage_error(:vote_smart, e)
  end

  def discover_vote_smart_election(service, vs_election, state, year, stage_stats)
    log "[Stage 1] Election: #{vs_election[:name]} (id=#{vs_election[:election_id]})"

    candidates = service.fetch_candidates_by_election(election_id: vs_election[:election_id])
    log "[Stage 1] #{candidates.size} candidates"
    return if candidates.empty?

    # Create separate primary and general elections from Vote Smart stages
    primary_election = find_or_create_election_for_date(vs_election[:primary_date], year) if vs_election[:primary_date]
    general_election = find_or_create_election_for_date(vs_election[:general_date], year) if vs_election[:general_date]

    # Fall back if neither stage has a date
    primary_election ||= find_or_create_election_for_date(nil, year)

    # Group candidates by office for race creation
    candidates.group_by { |c| c[:office] }.each do |office_name, office_candidates|
      next if office_name.blank?

      normalized = DiscoveryNormalizer.normalize_office_title(office_name)
      office_title = normalized[:office_title] || office_name

      # Group by district within office
      office_candidates.group_by { |c| c[:district] }.each do |district_name, district_candidates|
        district_number = extract_district_number(district_name) || normalized[:district_number]
        jurisdiction_code = infer_jurisdiction_code(office_title, state)

        begin
          # Create race on the primary election with all candidates
          primary_race = ElectionImportService.import_race(
            election: primary_election,
            office_title: office_title,
            jurisdiction_code: jurisdiction_code,
            district_number: district_number,
            verified: false,
            status: "upcoming",
            data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, election_id: vs_election[:election_id] } }
          )
          @results[:totals][:races] += 1 if primary_race.previously_new_record?

          district_candidates.each do |cd|
            import_vote_smart_candidate(primary_race, cd, stage_stats)
          end

          # Create empty race on the general election (no candidates until primary results)
          if general_election
            general_race = ElectionImportService.import_race(
              election: general_election,
              office_title: office_title,
              jurisdiction_code: jurisdiction_code,
              district_number: district_number,
              verified: false,
              status: "upcoming",
              data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, election_id: vs_election[:election_id] } }
            )
            @results[:totals][:races] += 1 if general_race.previously_new_record?
          end
        rescue => e
          log "[Stage 1] Error importing race #{office_title}: #{e.class}: #{e.message}"
          @results[:errors] << "Vote Smart: #{office_title}: #{e.message}"
        end
      end
    end
  rescue VoteSmartService::VoteSmartNotFoundError
    log "[Stage 1] No candidates for election #{vs_election[:election_id]}"
  rescue => e
    log "[Stage 1] Error with election #{vs_election[:name]}: #{e.class}: #{e.message}"
    @results[:errors] << "Vote Smart election #{vs_election[:name]}: #{e.message}"
  end

  def import_vote_smart_candidate(race, candidate_data, stage_stats)
    name = candidate_data[:name]&.strip
    return if name.blank?

    candidacy = ElectionImportService.import_candidacy(
      race: race,
      name: name,
      party: candidate_data[:party],
      vote_smart_id: candidate_data[:candidate_id],
      data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, candidate_id: candidate_data[:candidate_id] } }
    )
    stage_stats[:candidates] += 1 if candidacy.previously_new_record?
    @change_log << "New candidate: #{name} (#{race.name})" if candidacy.previously_new_record?
  rescue => e
    log "[Stage 1] Error importing candidate #{name}: #{e.class}: #{e.message}"
  end

  def import_vote_smart_measure(election, measure_data, state, stage_stats)
    title = measure_data[:title]
    return if title.blank?

    identifier = DiscoveryNormalizer.normalize_measure_id(title) || title

    measure = ElectionImportService.import_ballot_measure(
      election: election,
      identifier: identifier,
      title: title,
      jurisdiction_code: state.downcase,
      summary: nil,
      ballotpedia_url: nil,
      verified: false,
      data_sources: { "vote_smart" => { discovered_at: Time.current.iso8601, measure_id: measure_data[:measure_id] } }
    )
    if measure.previously_new_record?
      stage_stats[:measures] += 1
      @change_log << "New measure: #{identifier}"
    end
  rescue => e
    log "[Stage 1] Error importing measure #{title}: #{e.class}: #{e.message}"
    @results[:errors] << "Vote Smart measure #{title}: #{e.message}"
  end

  # ─── Stage 2: Ballotpedia (Discovery + Scrape) ─────────────────────

  def stage_ballotpedia(state, year)
    log "[Stage 2] Ballotpedia — #{state} #{year}"
    stage_stats = { urls_discovered: 0, urls_scraped: 0, urls_rechecked: 0, races: 0, candidates: 0, measures: 0, status: "ok" }

    unless WebSearchService.available?
      log "[Stage 2] Skipped (Exa API not configured)"
      @results[:stages][:ballotpedia] = stage_stats.merge(status: "skipped", summary: "Exa not configured")
      return
    end

    state_name = STATE_NAMES[state] || state

    indent do
      # Step 1: Discover new Ballotpedia URLs via Exa search
      [
        "#{state_name} elections #{year} site:ballotpedia.org",
        "#{state_name} ballot measures #{year} site:ballotpedia.org",
        "#{state_name} state legislature elections #{year} site:ballotpedia.org"
      ].each { |q| discover_ballotpedia_urls(q, stage_stats) }

      # Per tracked jurisdiction
      Jurisdiction.where(jurisdiction_type: "municipal").find_each do |j|
        discover_ballotpedia_urls("#{j.name} #{state_name} elections #{year} site:ballotpedia.org", stage_stats)
      end

      # Step 2: Scrape all newly discovered URLs + re-check due sources
      scrape_ballotpedia_sources(stage_stats)
    end

    @results[:stages][:ballotpedia] = stage_stats.merge(
      summary: "#{stage_stats[:urls_discovered]} discovered, #{stage_stats[:urls_scraped]} scraped → #{stage_stats[:races]} races, #{stage_stats[:candidates]} candidates, #{stage_stats[:measures]} measures"
    )
    @results[:totals][:races] += stage_stats[:races]
    @results[:totals][:candidates] += stage_stats[:candidates]
    @results[:totals][:measures] += stage_stats[:measures]
  rescue => e
    handle_stage_error(:ballotpedia, e)
  end

  def discover_ballotpedia_urls(query, stage_stats)
    log "[Stage 2] Searching: #{query}"

    result = WebSearchService.search(query, num_results: 5, include_content: false, include_domains: ["ballotpedia.org"])
    return unless result[:results].present?

    result[:results].each do |r|
      url = r[:url]
      next if url.blank? || DiscoverySource.exists?(url: url)

      DiscoverySource.create!(
        url: url,
        source_type: "ballotpedia",
        status: "active",
        metadata: { title: r[:title], discovered_at: Time.current.iso8601, search_query: query }
      )
      stage_stats[:urls_discovered] += 1
      @change_log << "New Ballotpedia URL: #{url}"
      log "[Stage 2] Discovered: #{url}"
    end
  rescue WebSearchService::Error => e
    log "[Stage 2] Search error: #{e.message}"
    @results[:errors] << "Ballotpedia search error: #{e.message}"
  end

  def scrape_ballotpedia_sources(stage_stats)
    # Scrape newly discovered (never checked) + due-for-recheck sources
    sources = DiscoverySource.where(source_type: "ballotpedia").active
      .where("last_checked_at IS NULL OR last_checked_at < ?", DiscoverySource::RECHECK_INTERVAL.ago)
    log "[Stage 2] Scraping #{sources.count} Ballotpedia sources"

    scraper = BallotpediaScraperService.new(verbose: verbose_logging)

    sources.find_each do |source|
      begin
        log "[Stage 2] Scraping: #{source.url}"
        result = scraper.process_url(source.url, verified: false, enrich: false)

        races_created = result[:races]&.count { |r| r[:import_status] == "created" } || 0
        candidates_created = result[:races]&.sum { |r| r[:candidates]&.count { |c| c[:import_status] == "created" } || 0 } || 0
        measures_created = result[:ballot_measures]&.count { |m| m[:import_status] == "created" } || 0

        stage_stats[:urls_scraped] += 1
        stage_stats[:races] += races_created
        stage_stats[:candidates] += candidates_created
        stage_stats[:measures] += measures_created

        was_previously_checked = source.last_checked_at.present?

        source.checked!(
          races_found: result[:races]&.size || 0,
          candidates_found: candidates_created,
          measures_found: result[:ballot_measures]&.size || 0,
          scrape_status: result[:status]
        )

        # Log new items to change log
        result[:races]&.each do |r|
          @change_log << "New race from Ballotpedia: #{r[:name]}" if r[:import_status] == "created"
        end
        result[:ballot_measures]&.each do |m|
          @change_log << "New measure from Ballotpedia: #{m[:identifier]}" if m[:import_status] == "created"
        end

        log "[Stage 2] Scraped #{source.url}: #{races_created} new races, #{candidates_created} new candidates, #{measures_created} new measures"

        if was_previously_checked
          stage_stats[:urls_rechecked] += 1
        end
      rescue => e
        log "[Stage 2] Error scraping #{source.url}: #{e.class}: #{e.message}"
        source.error!(e.message)
        @results[:errors] << "Ballotpedia scrape #{source.url}: #{e.message}"
      end
    end
  end

  # ─── Stage 3: SF Elections SODA ────────────────────────────────────

  def stage_sf_elections(year)
    log "[Stage 3] SF Elections SODA — #{year}"
    stage_stats = { measures: 0, status: "ok" }

    service = SfElectionsService.new
    election = find_or_create_election_for_year(year)
    props = service.fetch_ballot_props(year)

    if props.empty?
      log "[Stage 3] No ballot props found"
      @results[:stages][:sf_elections] = stage_stats.merge(summary: "No data for #{year}")
      return
    end

    indent do
      props.each do |p|
        identifier = "Prop #{p[:letter]}"
        measure = ElectionImportService.import_ballot_measure(
          election: election,
          identifier: identifier,
          title: p[:title],
          jurisdiction_code: "ca_sf",
          result: p[:passed] ? "passed" : "failed",
          yes_votes: p[:yes_votes],
          no_votes: p[:no_votes],
          yes_pct: p[:yes_pct],
          no_pct: p[:no_pct],
          measure_type: p[:kind],
          placed_by: p[:placed_by],
          verified: false,
          data_sources: { "sf_elections" => { discovered_at: Time.current.iso8601, year: year } }
        )
        stage_stats[:measures] += 1 if measure.previously_new_record?
        log "[Stage 3] #{identifier}: #{p[:title]}"
      end
    end

    record_discovery_source!(
      url: "https://data.sfgov.org/resource/#{SfElectionsService::BALLOT_PROPS_DATASET}.json?year=#{year}",
      source_type: "sf_soda",
      metadata: { year: year, props_found: props.size }
    )

    @results[:stages][:sf_elections] = stage_stats.merge(summary: "#{stage_stats[:measures]} measures")
    @results[:totals][:measures] += stage_stats[:measures]
  rescue => e
    handle_stage_error(:sf_elections, e)
  end

  # ─── Stage 4: CA SOS ──────────────────────────────────────────────

  def stage_ca_sos
    log "[Stage 4] CA Secretary of State"
    stage_stats = { measures: 0, status: "ok" }

    service = CaSosService.new
    election = find_or_create_election_for_year(@year)

    measures = service.fetch_ballot_measures
    sf_measures = service.fetch_sf_measures

    indent do
      [
        { data: measures, jurisdiction_code: "ca", label: "statewide" },
        { data: sf_measures, jurisdiction_code: "ca_sf", label: "SF" }
      ].each do |group|
        group[:data].each do |m|
          identifier = "Prop #{m[:number]}"
          measure = ElectionImportService.import_ballot_measure(
            election: election,
            identifier: identifier,
            title: m[:name],
            jurisdiction_code: group[:jurisdiction_code],
            yes_votes: m[:yes_votes],
            no_votes: m[:no_votes],
            yes_pct: m[:yes_pct],
            no_pct: m[:no_pct],
            verified: false,
            data_sources: { "ca_sos" => { discovered_at: Time.current.iso8601, scope: group[:label] } }
          )
          stage_stats[:measures] += 1 if measure.previously_new_record?
          log "[Stage 4] #{identifier}: #{m[:name]} (#{group[:label]})"
        rescue => e
          log "[Stage 4] Error: #{e.class}: #{e.message}"
          @results[:errors] << "CA SOS #{m[:number]}: #{e.message}"
        end
      end
    end

    record_discovery_source!(
      url: "https://api.sos.ca.gov/returns/ballot-measures",
      source_type: "ca_sos",
      metadata: { statewide: measures.size, sf: sf_measures.size }
    )

    @results[:stages][:ca_sos] = stage_stats.merge(summary: "#{stage_stats[:measures]} measures")
    @results[:totals][:measures] += stage_stats[:measures]
  rescue => e
    handle_stage_error(:ca_sos, e)
  end

  # ─── Helpers ───────────────────────────────────────────────────────

  # Find or create an election matching the given date. Falls back to year-based lookup.
  # Uses exact date match first, then creates with the provided date.
  def find_or_create_election_for_date(date_string, year)
    @election_cache ||= {}

    date = date_string.present? ? Date.parse(date_string) : nil
    cache_key = date || year

    @election_cache[cache_key] ||= begin
      if date
        # Exact date match first
        election = Election.find_by(date: date)
        election || ElectionImportService.import_election(
          jurisdiction_code: "ca", year: date.year, month: date.month, day: date.day,
          name: "#{date.strftime('%B %-d, %Y')} Election"
        )
      else
        # No date available — fall back to general election
        general = Date.new(year, 11, 3)
        election = Election.find_by(date: general) ||
                   Election.where("EXTRACT(YEAR FROM date) = ?", year).order(date: :asc).first
        election || ElectionImportService.import_election(
          jurisdiction_code: "ca", year: year, month: 11, day: 3,
          name: "#{year} General Election"
        )
      end
    end
  end

  # Convenience for stages that don't have a specific date (SF SODA, CA SOS — general ballot measures)
  def find_or_create_election_for_year(year)
    find_or_create_election_for_date(nil, year)
  end

  def build_snapshot
    {
      races: Race.pending_review.pluck(:id),
      measures: BallotMeasure.pending_review.pluck(:id)
    }
  end

  def compute_diff(previous)
    current_race_ids = Race.pending_review.pluck(:id)
    current_measure_ids = BallotMeasure.pending_review.pluck(:id)

    new_race_ids = current_race_ids - previous[:races]
    new_measure_ids = current_measure_ids - previous[:measures]

    {
      new_races: Race.where(id: new_race_ids).map { |r| { id: r.id, name: r.name } },
      new_measures: BallotMeasure.where(id: new_measure_ids).map { |m| { id: m.id, identifier: m.identifier, title: m.title } },
      updated_records: @change_log
    }
  end

  def record_discovery_source!(url:, source_type:, metadata:)
    source = DiscoverySource.find_or_initialize_by(url: url)
    source.source_type = source_type
    source.status = "active"
    source.metadata = (source.metadata || {}).merge(metadata)
    source.last_checked_at = Time.current
    source.save!
  end

  def handle_stage_error(stage, error)
    log "[#{stage}] Error: #{error.class}: #{error.message}"
    @results[:errors] << "#{stage}: #{error.message}"
    @results[:stages][stage] = { status: "error", summary: error.message }
  end

  def extract_district_number(district_name)
    return nil if district_name.blank?
    match = district_name.match(/(\d+)/)
    match ? match[1].to_i : nil
  end

  def infer_jurisdiction_code(office_title, state)
    case office_title
    when /Governor|State Assembly|State Senate|Lieutenant|Attorney General|Secretary of State/i
      state.downcase
    when /U\.S\. Senate|U\.S\. House|Congress/i
      "us"
    when /Mayor|Board of Supervisors|Assessor|Public Defender|City Attorney/i
      "ca_sf"
    else
      state.downcase
    end
  end
end
