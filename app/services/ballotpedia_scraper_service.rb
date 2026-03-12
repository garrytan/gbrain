class BallotpediaScraperService
  include VerboseLogging

  SCOPE_MAP = {
    "ca" => { scope_key: "state_exec", scope_value: "CA" },
    "ca_sf" => { scope_key: "local_exec", scope_value: "SAN FRANCISCO" },
    "us" => { scope_key: "national_exec", scope_value: "UNITED STATES" }
  }.freeze

  # URL path segments that indicate generic election/ballot list pages (not individual candidate pages)
  GENERIC_PAGE_PATTERNS = %w[election ballot_measures municipal_elections].freeze

  def initialize(verbose: false)
    self.verbose_logging = verbose
  end

  # Enrich a single person by searching Ballotpedia for their page.
  # Called from admin UI "Generate Bio" button.
  #
  # @param person [Person] the person to enrich
  # @param candidacy [Candidacy, nil] optional candidacy to enrich with endorsements/funding
  # @return [Hash] { status: :enriched/:skipped/:no_ballotpedia/:error, ... }
  def enrich_person(person, candidacy: nil, force: false)
    return { status: :skipped, message: "Bio already present" } if person.bio.present? && !force

    url = person.ballotpedia_url.presence || find_ballotpedia_url("#{person.name} ballotpedia")
    return { status: :no_ballotpedia, message: "No Ballotpedia page found for #{person.name}" } unless url

    # Scrape and extract
    scraped = scrape_with_retry(url)
    candidate_data = extract_candidate_via_haiku(scraped[:content], url)

    enriched_fields = apply_enrichment(person, candidacy, candidate_data)

    # Generate bio from full page content + structured data + Vote Smart (if available)
    bio = generate_bio(scraped[:content], person, candidate_data)
    if bio.present?
      person.update!(bio: bio)
      enriched_fields << "bio"
    end

    # Save ballotpedia_url
    unless person.ballotpedia_url.present?
      person.update!(ballotpedia_url: url)
      enriched_fields << "ballotpedia_url"
    end

    { status: :enriched, fields: enriched_fields, ballotpedia_url: url }
  rescue WebSearchService::Error => e
    { status: :error, message: "Search failed: #{e.message}" }
  rescue => e
    { status: :error, message: "#{e.class}: #{e.message}" }
  end

  # Enrich a single ballot measure with a plain-English summary from Ballotpedia.
  # Called from admin UI "Generate Summary" button.
  #
  # @param ballot_measure [BallotMeasure] the measure to enrich
  # @return [Hash] { status: :enriched/:skipped/:no_ballotpedia/:error }
  def enrich_measure(ballot_measure)
    return { status: :skipped, message: "Summary already present" } if ballot_measure.plain_english_summary.present?

    url = ballot_measure.ballotpedia_url.presence || find_ballotpedia_url("#{ballot_measure.identifier} #{ballot_measure.title} ballotpedia")
    return { status: :no_ballotpedia, message: "No Ballotpedia page found for #{ballot_measure.identifier}" } unless url

    scraped = scrape_with_retry(url)
    summary = extract_measure_summary_via_haiku(scraped[:content], url)

    ballot_measure.update!(plain_english_summary: summary)

    unless ballot_measure.ballotpedia_url.present?
      ballot_measure.update!(ballotpedia_url: url)
    end

    { status: :enriched, summary: summary }
  rescue WebSearchService::Error => e
    { status: :error, message: "Search failed: #{e.message}" }
  rescue => e
    { status: :error, message: "#{e.class}: #{e.message}" }
  end

  def process_import!(import)
    import.processing!
    log "[BallotpediaScraperService].process_import! - #{import.urls.size} URLs"

    total_races = 0
    total_candidates = 0
    total_measures = 0
    all_results = []

    import.urls.each_with_index do |url, idx|
      log "[BallotpediaScraperService].process_url - [#{idx + 1}/#{import.urls.size}] #{url}"
      result = process_url(url)
      all_results << result

      total_races += result[:races]&.count { |r| r[:import_status] == "created" } || 0
      total_candidates += result[:races]&.sum { |r| r[:candidates]&.count { |c| c[:import_status] == "created" } || 0 } || 0
      total_measures += result[:ballot_measures]&.count { |m| m[:import_status] == "created" } || 0

      import.update!(
        results: all_results,
        races_created: total_races,
        candidates_created: total_candidates,
        measures_created: total_measures
      )
    end

    import.complete!
    log "[BallotpediaScraperService].process_import! - complete: #{total_races} races, #{total_candidates} candidates, #{total_measures} measures"
  rescue => e
    import.failed!("#{e.class}: #{e.message}")
    raise
  end

  # Scrape a single Ballotpedia URL: fetch → extract via Haiku → import via ElectionImportService.
  # Called by ElectionDiscoveryService (verified: false, enrich: false) and process_import! (defaults).
  #
  # @param url [String] Ballotpedia URL to scrape
  # @param verified [Boolean] whether imported records should be verified (default: true for manual imports)
  # @param enrich [Boolean] whether to enrich candidates with bios and measures with summaries (default: true)
  # @return [Hash] { url:, status:, races:, ballot_measures:, errors: }
  def process_url(url, verified: true, enrich: true)
    scraped = scrape_with_retry(url)
    markdown = scraped[:content]
    page_title = scraped[:title]

    log "[BallotpediaScraperService].process_url - scraped #{markdown.to_s.length} chars"

    extracted = extract_via_haiku(markdown, url)
    import_result = import_extracted(extracted, source_url: url, verified: verified)

    if enrich
      # Enrich candidates with bios from individual Ballotpedia pages
      enrich_candidates(import_result[:races])

      # Enrich ballot measures with plain-English summaries
      enrich_measures(import_result[:ballot_measures])
    end

    {
      url: url,
      status: "complete",
      page_title: page_title,
      error: nil,
      elections: import_result[:elections],
      races: import_result[:races],
      ballot_measures: import_result[:ballot_measures],
      errors: import_result[:errors]
    }
  rescue => e
    log "[BallotpediaScraperService].process_url - FAILED: #{e.class}: #{e.message}"
    {
      url: url,
      status: "failed",
      page_title: nil,
      error: "#{e.class}: #{e.message}",
      elections: [],
      races: [],
      ballot_measures: [],
      errors: []
    }
  end

  private

  # Search Exa for a Ballotpedia URL matching the query.
  # Filters out generic election/ballot list pages.
  #
  # @param query [String] search query (e.g. "John Smith ballotpedia")
  # @return [String, nil] Ballotpedia URL or nil
  def find_ballotpedia_url(query)
    search_result = WebSearchService.search(
      query,
      num_results: 3,
      include_content: false
    )

    search_result[:results]
      &.map { |r| r[:url] }
      &.find do |u|
        next false unless u&.include?("ballotpedia.org")
        path = URI.parse(u).path.to_s.downcase
        GENERIC_PAGE_PATTERNS.none? { |pattern| path.include?(pattern) }
      end
  end

  CDN_ERROR_PATTERN = /50[0-9]|backend fetch failed/i

  def scrape_with_retry(url, max_attempts: 3)
    max_attempts.times do |attempt|
      scraped = FirecrawlService.scrape(url)
      title = scraped[:title].to_s

      if title.match?(CDN_ERROR_PATTERN)
        if attempt < max_attempts - 1
          log "[BallotpediaScraperService].scrape_with_retry - attempt #{attempt + 1}/#{max_attempts} got CDN error (#{title.truncate(60)}), retrying in 3s..."
          sleep 3
        else
          log "[BallotpediaScraperService].scrape_with_retry - Firecrawl CDN blocked after #{max_attempts} attempts, falling back to Exa content fetch"
          return fetch_via_exa(url)
        end
      else
        return scraped
      end
    end
  end

  def fetch_via_exa(url)
    result = WebSearchService.fetch_content(url)
    log "[BallotpediaScraperService].fetch_via_exa - got #{result[:content].to_s.length} chars from Exa"
    { content: result[:content], title: result[:title], url: result[:url] }
  rescue => e
    raise "Ballotpedia CDN error and Exa fallback also failed: #{e.class}: #{e.message}"
  end

  def extract_via_haiku(markdown, url)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    office_context = build_office_context
    jurisdiction_context = build_jurisdiction_context
    system_prompt = <<~SYSTEM
      You are a structured data extraction assistant. Extract election race, candidate, and ballot measure data from Ballotpedia page content.

      Known offices and jurisdictions in our database:
      #{office_context}

      #{jurisdiction_context}

      Rules for races:
      - Use exact office titles from the list above
      - Use exact jurisdiction codes from the list above
      - election_type should be one of: general, primary, special, runoff, recall
      - party should be one of: Democrat, Republican, Independent, Green, Libertarian, Nonpartisan, No Party Preference
      - If you cannot determine a field, use null
      - Each race must include its own election_date and election_type
      - district_number: Extract from the page title or race description.
        "2nd Congressional District" → 2, "District 4" → 4, "State Senate District 11" → 11.
        Only use null for truly at-large/citywide races with no district number.

      Rules for ballot measures:
      - jurisdiction_code: "ca" for statewide California measures, "ca_sf" for San Francisco local measures, "us" for federal
      - measure_type mapping: "initiated state statute" or citizen initiative → "initiative", "legislatively referred" → "referendum", "bond" → "bond", "constitutional amendment" → "constitutional_amendment", "charter amendment" → "charter_amendment", "tax measure" → "tax", "ordinance" → "ordinance"
      - status mapping: "on the ballot" → "on_ballot", "cleared for signature gathering" or "gathering signatures" → "gathering_signatures", "qualified" → "qualified", "withdrawn" → "withdrawn", "failed to qualify" → "failed_to_qualify"
      - placed_by mapping: "legislature" → "legislature", citizen initiative → "initiative", "referendum" → "referendum", board of supervisors → "supervisors"
      - identifier: The official ballot number/letter (e.g. "Proposition 1", "Measure A"). If no official number has been assigned yet, use null.

      A page may contain races, ballot measures, or both. Extract all that are present.
    SYSTEM

    tool = {
      name: "extract_election_data",
      description: "Extract structured election, race, candidate, and ballot measure data from a Ballotpedia page.",
      input_schema: {
        type: "object",
        properties: {
          races: {
            type: "array",
            items: {
              type: "object",
              required: %w[office_title jurisdiction_code election_date election_type candidates],
              properties: {
                office_title: { type: "string", description: "Exact office title from the known offices list" },
                jurisdiction_code: { type: "string", description: "Jurisdiction code (e.g. ca_sf, ca, us)" },
                district_number: { type: ["integer", "null"], description: "District number or null for citywide" },
                election_date: { type: "string", description: "YYYY-MM-DD format" },
                election_type: { type: "string", enum: %w[general primary special runoff recall] },
                candidates: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["name"],
                    properties: {
                      name: { type: "string" },
                      party: { type: ["string", "null"] },
                      is_incumbent: { type: "boolean", description: "Whether this candidate is the incumbent" },
                      withdrew: { type: "boolean", description: "Whether this candidate withdrew" },
                      campaign_website: { type: ["string", "null"] },
                      ballotpedia_url: { type: ["string", "null"], description: "URL of the candidate's Ballotpedia page, extracted from markdown hyperlinks" }
                    }
                  }
                }
              }
            }
          },
          ballot_measures: {
            type: "array",
            items: {
              type: "object",
              required: %w[title jurisdiction_code election_date],
              properties: {
                identifier: { type: ["string", "null"], description: "Official ballot number/letter (e.g. 'Proposition 1', 'Measure A'). Null if not yet assigned." },
                title: { type: "string", description: "Short title of the measure" },
                jurisdiction_code: { type: "string", description: "Jurisdiction code: 'ca' for statewide, 'ca_sf' for SF local" },
                election_date: { type: "string", description: "YYYY-MM-DD format" },
                status: { type: ["string", "null"], description: "on_ballot, gathering_signatures, qualified, withdrawn, or failed_to_qualify" },
                measure_type: { type: ["string", "null"], description: "initiative, referendum, bond, constitutional_amendment, charter_amendment, tax, ordinance" },
                placed_by: { type: ["string", "null"], description: "legislature, initiative, referendum, supervisors" },
                official_summary: { type: ["string", "null"], description: "Official summary text if available" },
                ballotpedia_url: { type: ["string", "null"], description: "URL of the Ballotpedia page for this measure" }
              }
            }
          }
        }
      }
    }

    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: "Extract election data from this Ballotpedia page (#{url}):\n\n#{markdown}" }],
      tools: [tool],
      tool_choice: { type: "tool", name: "extract_election_data" },
      max_tokens: 4096
    )

    tool_use = response[:tool_use]&.first
    raise "Haiku did not return tool_use" unless tool_use

    extracted = tool_use[:input].deep_stringify_keys
    log "[BallotpediaScraperService].extract_via_haiku - extracted #{extracted['races']&.size || 0} races, #{extracted['ballot_measures']&.size || 0} measures"
    extracted
  end

  def build_office_context
    offices = Office.includes(:jurisdiction).map do |office|
      "- #{office.title} (#{office.jurisdiction.code})"
    end
    offices.join("\n")
  end

  def build_jurisdiction_context
    <<~CONTEXT
      Jurisdiction codes for ballot measures:
      - "ca" → statewide California (propositions, state ballot measures)
      - "ca_sf" → San Francisco local (city measures, charter amendments)
      - "us" → federal/national
    CONTEXT
  end

  def import_extracted(extracted, source_url: nil, verified: true)
    elections = []
    races = []
    ballot_measures = []
    errors = []

    # Collect all items (races + measures) to determine election dates
    all_items = (extracted["races"] || []) + (extracted["ballot_measures"] || [])
    grouped_by_date = all_items.group_by { |item| item["election_date"] }

    # Build election lookup by date
    election_by_date = {}
    grouped_by_date.each do |date_str, items|
      begin
        date = Date.parse(date_str)
        jurisdiction_code = items.first["jurisdiction_code"] || "ca_sf"

        election = ElectionImportService.import_election(
          jurisdiction_code: jurisdiction_code,
          year: date.year,
          month: date.month,
          day: date.day,
          name: build_election_name(date, jurisdiction_code)
        )

        election_by_date[date_str] = election
        elections << { election_id: election.id, election_name: election.name }
      rescue => e
        errors << "Election creation failed for #{date_str}: #{e.message}"
        log "[BallotpediaScraperService].import_extracted - election error: #{e.message}"
      end
    end

    # Import races
    (extracted["races"] || []).each do |race_hash|
      election = election_by_date[race_hash["election_date"]]
      next unless election

      begin
        office_title = race_hash["office_title"]
        district_number = race_hash["district_number"]
        jcode = race_hash["jurisdiction_code"] || "ca_sf"
        race_election_type = race_hash["election_type"]

        race = ElectionImportService.import_race(
          election: election,
          office_title: office_title,
          jurisdiction_code: jcode,
          district_number: district_number,
          status: "upcoming",
          ballotpedia_url: source_url,
          verified: verified,
          data_sources: verified ? {} : { "ballotpedia" => { discovered_at: Time.current.iso8601, source_url: source_url } }
        )

        race_import_status = race.previously_new_record? ? "created" : "unchanged"

        race.update!(race_type: race_election_type) if race_election_type.present?
        if race_import_status == "unchanged" && race.saved_changes?
          race_import_status = "updated"
        end

        candidates_imported = []
        (race_hash["candidates"] || []).each do |cand|
          begin
            candidacy = ElectionImportService.import_candidacy(
              race: race,
              name: cand["name"],
              party: cand["party"] || "No Party Preference",
              incumbent: cand["is_incumbent"] || false,
              withdrew: cand["withdrew"] || false,
              campaign_website: cand["campaign_website"],
              ballotpedia_url: cand["ballotpedia_url"]
            )
            cand_status = candidacy.previously_new_record? ? "created" : "unchanged"
            candidates_imported << {
              name: cand["name"],
              party: cand["party"],
              is_incumbent: cand["is_incumbent"] || false,
              import_status: cand_status
            }
          rescue => e
            errors << "Candidate '#{cand['name']}' failed: #{e.message}"
            log "[BallotpediaScraperService].import_extracted - candidate error: #{e.message}"
          end
        end

        races << {
          race_id: race.id,
          name: race.name,
          import_status: race_import_status,
          candidates_imported: candidates_imported.size,
          candidates: candidates_imported,
          extracted: {
            office_title: race_hash["office_title"],
            jurisdiction_code: race_hash["jurisdiction_code"],
            district_number: race_hash["district_number"],
            election_date: race_hash["election_date"],
            election_type: race_hash["election_type"]
          }
        }
      rescue ActiveRecord::RecordNotFound => e
        errors << "Office not found: #{race_hash['office_title']}"
        log "[BallotpediaScraperService].import_extracted - office not found: #{race_hash['office_title']}"
      rescue => e
        errors << "Race import failed for #{race_hash['office_title']}: #{e.message}"
        log "[BallotpediaScraperService].import_extracted - race error: #{e.message}"
      end
    end

    # Import ballot measures
    (extracted["ballot_measures"] || []).each do |measure_hash|
      election = election_by_date[measure_hash["election_date"]]
      next unless election

      begin
        scope = SCOPE_MAP[measure_hash["jurisdiction_code"]] || {}
        identifier = measure_hash["identifier"].presence || measure_hash["title"]

        # Pre-check existence since import_ballot_measure always calls update!
        # which resets previously_new_record?
        existed_before = BallotMeasure.where(election: election, identifier: identifier).exists?

        measure = ElectionImportService.import_ballot_measure(
          election: election,
          identifier: identifier,
          title: measure_hash["title"],
          jurisdiction_code: measure_hash["jurisdiction_code"],
          summary: measure_hash["official_summary"],
          measure_type: measure_hash["measure_type"],
          placed_by: measure_hash["placed_by"],
          status: measure_hash["status"],
          ballotpedia_url: measure_hash["ballotpedia_url"],
          scope_key: scope[:scope_key],
          scope_value: scope[:scope_value],
          verified: verified,
          data_sources: verified ? {} : { "ballotpedia" => { discovered_at: Time.current.iso8601, source_url: source_url } }
        )

        if !existed_before
          measure_import_status = "created"
        elsif measure.saved_changes?
          measure_import_status = "updated"
        else
          measure_import_status = "unchanged"
        end

        ballot_measures << {
          measure_id: measure.id,
          identifier: measure.identifier,
          title: measure.title,
          status: measure.status,
          import_status: measure_import_status,
          extracted: {
            jurisdiction_code: measure_hash["jurisdiction_code"],
            scope_key: scope[:scope_key],
            scope_value: scope[:scope_value]
          }
        }
      rescue => e
        errors << "Measure import failed for #{measure_hash['identifier'] || measure_hash['title']}: #{e.message}"
        log "[BallotpediaScraperService].import_extracted - measure error: #{e.message}"
      end
    end

    { elections: elections.uniq, races: races, ballot_measures: ballot_measures, errors: errors }
  end

  def enrich_candidates(race_results)
    race_results.each do |race_result|
      race_id = race_result[:race_id]
      next unless race_id

      candidacies = Candidacy.includes(:person).where(race_id: race_id)

      candidacies.each do |candidacy|
        person = candidacy.person
        next if person.bio.present?
        next if person.ballotpedia_url.blank?

        begin
          sleep 1 # Throttle to avoid Ballotpedia CDN 503s
          scraped = scrape_with_retry(person.ballotpedia_url)
          candidate_data = extract_candidate_via_haiku(scraped[:content], person.ballotpedia_url)

          enriched_fields = apply_enrichment(person, candidacy, candidate_data)

          bio = generate_bio(scraped[:content], person, candidate_data)
          if bio.present?
            person.update!(bio: bio)
            enriched_fields << "bio"
          end

          # Update results JSON for this candidate
          cand_result = race_result[:candidates]&.find { |c| c[:name] == person.name }
          if cand_result
            cand_result[:enriched] = true
            cand_result[:enrichment_fields] = enriched_fields
          end

          log "[BallotpediaScraperService].enrich_candidates - enriched #{person.name}: #{enriched_fields.join(', ')}"
        rescue => e
          log "[BallotpediaScraperService].enrich_candidates - FAILED for #{person.name}: #{e.class}: #{e.message}"
          cand_result = race_result[:candidates]&.find { |c| c[:name] == person.name }
          if cand_result
            cand_result[:enriched] = false
            cand_result[:enrichment_error] = e.message
          end
        end
      end
    end
  end

  def enrich_measures(measure_results)
    measure_results.each do |measure_result|
      measure_id = measure_result[:measure_id]
      next unless measure_id

      measure = BallotMeasure.find_by(id: measure_id)
      next unless measure
      next if measure.plain_english_summary.present?
      next if measure.ballotpedia_url.blank?

      begin
        sleep 1 # Throttle to avoid Ballotpedia CDN 503s
        scraped = scrape_with_retry(measure.ballotpedia_url)
        summary = extract_measure_summary_via_haiku(scraped[:content], measure.ballotpedia_url)

        measure.update!(plain_english_summary: summary)

        measure_result[:enriched] = true
        log "[BallotpediaScraperService].enrich_measures - enriched #{measure.identifier}: summary generated"
      rescue => e
        log "[BallotpediaScraperService].enrich_measures - FAILED for #{measure.identifier}: #{e.class}: #{e.message}"
        measure_result[:enriched] = false
        measure_result[:enrichment_error] = e.message
      end
    end
  end

  def extract_measure_summary_via_haiku(markdown, url)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    system_prompt = <<~SYSTEM
      You are a structured data extraction assistant. Extract a plain-English summary of what this ballot measure does from its Ballotpedia page content.
    SYSTEM

    tool = {
      name: "extract_measure_summary",
      description: "Extract a plain-English summary of a ballot measure.",
      input_schema: {
        type: "object",
        required: ["plain_english_summary"],
        properties: {
          plain_english_summary: {
            type: "string",
            description: "A neutral 2-3 sentence plain-English summary of what this ballot measure does. No jargon. Focus on what changes if it passes."
          }
        }
      }
    }

    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: "Write a neutral 2-3 sentence plain-English summary of what this ballot measure does. No jargon. Focus on what changes if it passes.\n\nBallotpedia page (#{url}):\n\n#{markdown}" }],
      tools: [tool],
      tool_choice: { type: "tool", name: "extract_measure_summary" },
      max_tokens: 1024
    )

    tool_use = response[:tool_use]&.first
    raise "Haiku did not return tool_use for measure summary" unless tool_use

    extracted = tool_use[:input].deep_stringify_keys
    summary = extracted["plain_english_summary"]
    log "[BallotpediaScraperService].extract_measure_summary_via_haiku - extracted summary from #{url}"
    summary
  end

  # Apply extracted candidate data to person and candidacy records.
  # Returns array of enriched field names.
  def apply_enrichment(person, candidacy, candidate_data)
    enriched_fields = []

    # Update Person fields
    person_updates = {}
    if candidate_data["photo_url"].present?
      person_updates[:photo_url] = candidate_data["photo_url"]
      enriched_fields << "photo_url"
    end
    if candidate_data["social_links"].present? && candidate_data["social_links"].values.any?(&:present?)
      person_updates[:social_links] = candidate_data["social_links"]
      enriched_fields << "social_links"
    end
    if candidate_data["campaign_website"].present?
      person_updates[:website] = candidate_data["campaign_website"]
      enriched_fields << "website"
    end
    if candidate_data["previous_offices"].present? && candidate_data["previous_offices"].any?
      person_updates[:previous_offices] = candidate_data["previous_offices"]
      enriched_fields << "previous_offices"
    end
    person.update!(person_updates) if person_updates.any?

    # Update Candidacy fields (if provided)
    if candidacy
      candidacy_updates = {}
      if candidate_data["endorsements"].present? && candidate_data["endorsements"].any?
        candidacy_updates[:endorsements] = candidate_data["endorsements"]
        enriched_fields << "endorsements"
      end
      if candidate_data["funding_raised_cents"].present?
        candidacy_updates[:funding_raised_cents] = candidate_data["funding_raised_cents"]
        enriched_fields << "funding_raised_cents"
      end
      if candidate_data["funding_spent_cents"].present?
        candidacy_updates[:funding_spent_cents] = candidate_data["funding_spent_cents"]
        enriched_fields << "funding_spent_cents"
      end
      if candidate_data["policy_positions"].present? && candidate_data["policy_positions"].any?
        candidacy_updates[:policy_positions] = candidate_data["policy_positions"]
        enriched_fields << "policy_positions"
      end
      candidacy.update!(candidacy_updates) if candidacy_updates.any?
    end

    enriched_fields
  end

  def extract_candidate_via_haiku(markdown, url)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    system_prompt = <<~SYSTEM
      You are a structured data extraction assistant. Extract candidate biographical and campaign data from a Ballotpedia candidate page.
      Extract all available information. If a field is not found on the page, use null.
      For funding amounts, convert to cents (e.g. $1,234,567 → 123456700).
      For endorsements, include the endorsing organization/person name and date if available.
    SYSTEM

    tool = {
      name: "extract_candidate_data",
      description: "Extract structured candidate data from a Ballotpedia candidate page.",
      input_schema: {
        type: "object",
        properties: {
          photo_url: { type: ["string", "null"], description: "URL of the candidate's photo" },
          social_links: {
            type: "object",
            properties: {
              twitter: { type: ["string", "null"] },
              facebook: { type: ["string", "null"] },
              instagram: { type: ["string", "null"] },
              linkedin: { type: ["string", "null"] },
              youtube: { type: ["string", "null"] }
            }
          },
          campaign_website: { type: ["string", "null"], description: "Campaign website URL" },
          endorsements: {
            type: "array",
            items: {
              type: "object",
              properties: {
                org: { type: "string", description: "Name of endorsing organization or person" },
                date: { type: ["string", "null"], description: "Date of endorsement in YYYY-MM-DD format" }
              }
            }
          },
          funding_raised_cents: { type: ["integer", "null"], description: "Total campaign funding raised in cents" },
          funding_spent_cents: { type: ["integer", "null"], description: "Total campaign funding spent in cents" },
          policy_positions: {
            type: "object",
            description: "Key policy positions as topic → stance mappings"
          },
          previous_offices: {
            type: "array",
            items: { type: "string" },
            description: "List of previously held offices"
          }
        }
      }
    }

    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: "Extract candidate data from this Ballotpedia page (#{url}):\n\n#{markdown}" }],
      tools: [tool],
      tool_choice: { type: "tool", name: "extract_candidate_data" },
      max_tokens: 4096
    )

    tool_use = response[:tool_use]&.first
    raise "Haiku did not return tool_use for candidate extraction" unless tool_use

    extracted = tool_use[:input].deep_stringify_keys
    log "[BallotpediaScraperService].extract_candidate_via_haiku - extracted from #{url}"
    extracted
  end

  def generate_bio(markdown, person, candidate_data)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    # Build context from all available sources
    context_parts = []
    context_parts << "Ballotpedia page content:\n#{markdown}"

    if candidate_data.present?
      context_parts << "Extracted structured data:\n#{candidate_data.to_json}"
    end

    # Include Vote Smart data if available on the person record
    if person.interest_group_ratings.present?
      context_parts << "Vote Smart data:\n#{person.interest_group_ratings.to_json}"
    end

    system_prompt = <<~SYSTEM
      You are writing candidate biographies for a nonpartisan voter guide called Garry's List.
      Write a single paragraph of 4-6 sentences. Be factual, balanced, and informative.
      Include the candidate's background, key policy positions, notable endorsements, and previous offices held.
      Use all available information from the sources provided.
      Do not include any preamble or labels — just the biography paragraph.
    SYSTEM

    tool = {
      name: "write_bio",
      description: "Write a biographical paragraph for a candidate.",
      input_schema: {
        type: "object",
        properties: {
          bio: { type: "string", description: "4-6 sentence biographical paragraph" }
        },
        required: ["bio"]
      }
    }

    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: "Write a bio for #{person.name}.\n\n#{context_parts.join("\n\n")}" }],
      tools: [tool],
      tool_choice: { type: "tool", name: "write_bio" },
      max_tokens: 2048
    )

    tool_use = response[:tool_use]&.first
    return nil unless tool_use

    bio = tool_use[:input]["bio"]
    log "[BallotpediaScraperService].generate_bio - generated #{bio&.length || 0} chars for #{person.name}"
    bio
  end

  def build_election_name(date, jurisdiction_code)
    "#{date.strftime('%B %-d, %Y')} Election"
  end
end
