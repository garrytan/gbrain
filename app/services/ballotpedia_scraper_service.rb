class BallotpediaScraperService
  include VerboseLogging

  def initialize(verbose: false)
    self.verbose_logging = verbose
  end

  def process_import!(import)
    import.processing!
    log "[BallotpediaScraperService].process_import! - #{import.urls.size} URLs"

    total_races = 0
    total_candidates = 0
    all_results = []

    import.urls.each_with_index do |url, idx|
      log "[BallotpediaScraperService].process_url - [#{idx + 1}/#{import.urls.size}] #{url}"
      result = process_url(url)
      all_results << result

      total_races += result[:races]&.size || 0
      total_candidates += result[:races]&.sum { |r| r[:candidates_imported] || 0 } || 0

      import.update!(
        results: all_results,
        races_created: total_races,
        candidates_created: total_candidates
      )
    end

    import.complete!
    log "[BallotpediaScraperService].process_import! - complete: #{total_races} races, #{total_candidates} candidates"
  rescue => e
    import.failed!("#{e.class}: #{e.message}")
    raise
  end

  private

  def process_url(url)
    scraped = FirecrawlService.scrape(url)
    markdown = scraped[:content]
    page_title = scraped[:title]

    log "[BallotpediaScraperService].process_url - scraped #{markdown.to_s.length} chars"

    extracted = extract_via_haiku(markdown, url)
    import_result = import_extracted(extracted)

    {
      url: url,
      status: "complete",
      page_title: page_title,
      error: nil,
      elections: import_result[:elections],
      races: import_result[:races],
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
      errors: []
    }
  end

  def extract_via_haiku(markdown, url)
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    office_context = build_office_context
    system_prompt = <<~SYSTEM
      You are a structured data extraction assistant. Extract election race and candidate data from Ballotpedia page content.

      Known offices and jurisdictions in our database:
      #{office_context}

      Rules:
      - Use exact office titles from the list above
      - Use exact jurisdiction codes from the list above
      - election_type should be one of: general, primary, special, runoff, recall
      - party should be one of: Democrat, Republican, Independent, Green, Libertarian, Nonpartisan, No Party Preference
      - If you cannot determine a field, use null
      - Each race must include its own election_date and election_type
      - district_number should be an integer or null for citywide/at-large races
    SYSTEM

    tool = {
      name: "extract_election_data",
      description: "Extract structured election, race, and candidate data from a Ballotpedia page.",
      input_schema: {
        type: "object",
        required: ["races"],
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
                      campaign_website: { type: ["string", "null"] }
                    }
                  }
                }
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
    log "[BallotpediaScraperService].extract_via_haiku - extracted #{extracted['races']&.size || 0} races"
    extracted
  end

  def build_office_context
    offices = Office.includes(:jurisdiction).map do |office|
      "- #{office.title} (#{office.jurisdiction.code})"
    end
    offices.join("\n")
  end

  def import_extracted(extracted)
    elections = []
    races = []
    errors = []

    # Group races by date only — one election per date.
    # Race-level type (special, primary) is set on the Race, not the Election.
    grouped = (extracted["races"] || []).group_by { |r| r["election_date"] }

    grouped.each do |date_str, race_data|
      begin
        date = Date.parse(date_str)
        jurisdiction_code = race_data.first["jurisdiction_code"] || "ca_sf"

        election = ElectionImportService.import_election(
          jurisdiction_code: jurisdiction_code,
          year: date.year,
          month: date.month,
          day: date.day,
          name: build_election_name(date, jurisdiction_code)
        )

        elections << { election_id: election.id, election_name: election.name }
      rescue => e
        errors << "Election creation failed for #{date_str}: #{e.message}"
        log "[BallotpediaScraperService].import_extracted - election error: #{e.message}"
        next
      end

      race_data.each do |race_hash|
        begin
          office_title = race_hash["office_title"]
          district_number = race_hash["district_number"]
          jcode = race_hash["jurisdiction_code"] || jurisdiction_code
          race_election_type = race_hash["election_type"]

          race = ElectionImportService.import_race(
            election: election,
            office_title: office_title,
            jurisdiction_code: jcode,
            district_number: district_number,
            status: "upcoming"
          )

          # Set race-level type based on what Ballotpedia reported
          race.update!(race_type: race_election_type) if race_election_type.present?

          candidates_imported = []
          (race_hash["candidates"] || []).each do |cand|
            begin
              ElectionImportService.import_candidacy(
                race: race,
                name: cand["name"],
                party: cand["party"] || "No Party Preference",
                incumbent: cand["is_incumbent"] || false,
                withdrew: cand["withdrew"] || false,
                campaign_website: cand["campaign_website"]
              )
              candidates_imported << {
                name: cand["name"],
                party: cand["party"],
                is_incumbent: cand["is_incumbent"] || false
              }
            rescue => e
              errors << "Candidate '#{cand['name']}' failed: #{e.message}"
              log "[BallotpediaScraperService].import_extracted - candidate error: #{e.message}"
            end
          end

          races << {
            race_id: race.id,
            name: race.name,
            candidates_imported: candidates_imported.size,
            candidates: candidates_imported
          }
        rescue ActiveRecord::RecordNotFound => e
          errors << "Office not found: #{race_hash['office_title']}"
          log "[BallotpediaScraperService].import_extracted - office not found: #{race_hash['office_title']}"
        rescue => e
          errors << "Race import failed for #{race_hash['office_title']}: #{e.message}"
          log "[BallotpediaScraperService].import_extracted - race error: #{e.message}"
        end
      end
    end

    { elections: elections, races: races, errors: errors }
  end

  def build_election_name(date, jurisdiction_code)
    "#{date.strftime('%B %-d, %Y')} Election"
  end
end
