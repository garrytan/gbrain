# Scrapes external voter guide pages and extracts endorsement data.
# Populates candidacy.endorsements JSONB with structured endorsement entries.
#
# Data flow:
#   Organization.voter_guide_urls
#     → Firecrawl (fetch markdown)
#     → Haiku tool-use (extract endorsements)
#     → DiscoveryNormalizer (fuzzy match to Candidacy records)
#     → candidacy.endorsements JSONB
#
# AI never writes gl_endorsement — that's always a manual admin decision.
#
# Usage:
#   service = VoterGuideScraperService.new(organization: org, election: election)
#   result = service.scrape_and_store!
#   # => { imported: 12, unmatched: 3, errors: [], unmatched_names: ["Bob Jones"] }
class VoterGuideScraperService
  include DiscoveryNormalizer

  SCRAPE_DELAY = 1.0 # seconds between Firecrawl calls

  def initialize(organization:, election:, verbose: false)
    @organization = organization
    @election = election
    @verbose = verbose
    @candidacies = election.candidacies.includes(:person, :race).where(races: { verified: true })
  end

  def scrape_and_store!
    urls = @organization.voter_guide_urls
    return { imported: 0, unmatched: 0, errors: ["No voter guide URLs configured"] } if urls.blank?

    total_imported = 0
    total_unmatched = 0
    all_errors = []
    all_unmatched_names = []

    urls.each do |url|
      log "Scraping #{@organization.name} voter guide: #{url}"

      result = scrape_url(url)
      total_imported += result[:imported]
      total_unmatched += result[:unmatched]
      all_errors.concat(result[:errors])
      all_unmatched_names.concat(result[:unmatched_names])

      sleep SCRAPE_DELAY if urls.size > 1
    end

    {
      imported: total_imported,
      unmatched: total_unmatched,
      errors: all_errors,
      unmatched_names: all_unmatched_names
    }
  end

  private

  def scrape_url(url)
    markdown = fetch_page(url)
    return { imported: 0, unmatched: 0, errors: ["Failed to fetch #{url}"], unmatched_names: [] } unless markdown

    endorsements = extract_endorsements(markdown, url)
    return { imported: 0, unmatched: 0, errors: ["No endorsements extracted from #{url}"], unmatched_names: [] } if endorsements.blank?

    log "Extracted #{endorsements.size} endorsements from #{url}"

    match_and_store(endorsements, url)
  rescue => e
    Rails.logger.error("[VoterGuideScraperService] Error scraping #{url}: #{e.message}")
    { imported: 0, unmatched: 0, errors: ["#{url}: #{e.message}"], unmatched_names: [] }
  end

  def fetch_page(url)
    result = FirecrawlService.scrape(url)
    result[:content]
  rescue FirecrawlService::Error => e
    Rails.logger.error("[VoterGuideScraperService] Firecrawl error for #{url}: #{e.message}")
    nil
  end

  MAX_MARKDOWN_LENGTH = 100_000

  def extract_endorsements(markdown, url)
    markdown = markdown.truncate(MAX_MARKDOWN_LENGTH) if markdown.length > MAX_MARKDOWN_LENGTH
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    system_prompt = <<~SYSTEM
      You are a structured data extraction assistant. Extract ALL candidate endorsements and ballot measure positions from this voter guide page.
      For each endorsement, extract:
      - The candidate's full name
      - The race/office they're running for (e.g. "Mayor", "Supervisor District 4", "State Assembly District 19")
      - The organization's position: "endorsed" if they support this candidate, "opposed" if they explicitly oppose
      For ballot measures, extract:
      - The measure identifier (e.g. "Prop A", "Measure J")
      - The position: "yes" or "no"
      If the guide endorses one candidate in a race, the other candidates in that race are NOT "opposed" — they simply have no endorsement. Only mark "opposed" if the guide explicitly says to vote against someone.
    SYSTEM

    tool = {
      name: "extract_voter_guide_endorsements",
      description: "Extract all endorsements and ballot measure positions from a voter guide page.",
      input_schema: {
        type: "object",
        required: ["candidate_endorsements", "measure_positions"],
        properties: {
          candidate_endorsements: {
            type: "array",
            items: {
              type: "object",
              required: ["candidate_name", "race_description", "position"],
              properties: {
                candidate_name: { type: "string", description: "Full name of the endorsed candidate" },
                race_description: { type: "string", description: "Race/office name, e.g. 'Mayor', 'Supervisor District 4'" },
                position: { type: "string", enum: ["endorsed", "opposed"] }
              }
            }
          },
          measure_positions: {
            type: "array",
            items: {
              type: "object",
              required: ["measure_id", "position"],
              properties: {
                measure_id: { type: "string", description: "Measure identifier, e.g. 'Prop A', 'Measure J'" },
                position: { type: "string", enum: ["yes", "no"] }
              }
            }
          }
        }
      }
    }

    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: "Extract all endorsements from this voter guide page (#{url}):\n\n#{markdown}" }],
      tools: [tool],
      tool_choice: { type: "tool", name: "extract_voter_guide_endorsements" },
      max_tokens: 8192
    )

    tool_use = response[:tool_use]&.first
    unless tool_use
      Rails.logger.warn("[VoterGuideScraperService] Haiku did not return tool_use for #{url}")
      return []
    end

    extracted = tool_use[:input].deep_stringify_keys
    extracted["candidate_endorsements"] || []
  end

  def match_and_store(endorsements, source_url)
    imported = 0
    unmatched = 0
    unmatched_names = []

    endorsements.each do |endorsement|
      candidacy = find_matching_candidacy(
        endorsement["candidate_name"],
        endorsement["race_description"]
      )

      if candidacy
        store_endorsement(candidacy, endorsement, source_url)
        imported += 1
        log "  ✓ #{endorsement['candidate_name']} → #{candidacy.person.name} (#{candidacy.race.name})"
      else
        unmatched += 1
        unmatched_names << endorsement["candidate_name"]
        log "  ✗ #{endorsement['candidate_name']} (#{endorsement['race_description']}) — no match"
      end
    end

    { imported: imported, unmatched: unmatched, errors: [], unmatched_names: unmatched_names }
  end

  def find_matching_candidacy(candidate_name, race_description)
    normalized = normalize_candidate_name(candidate_name)
    return nil unless normalized[:normalized_name]

    search_name = normalized[:normalized_name].downcase

    # Try exact normalized name match first
    matches = @candidacies.select do |c|
      person_normalized = normalize_candidate_name(c.person.name)[:normalized_name]&.downcase
      person_normalized == search_name
    end

    return matches.first if matches.size == 1

    # Multiple matches — narrow by race description
    if matches.size > 1 && race_description.present?
      race_info = normalize_office_title(race_description)
      refined = matches.select do |c|
        race_title = normalize_office_title(c.race.name)
        titles_match?(race_title, race_info)
      end
      return refined.first if refined.any?
    end

    # No exact match — try last-name match with race context
    if matches.empty? && race_description.present?
      last_name = search_name.split.last
      race_info = normalize_office_title(race_description)

      last_name_matches = @candidacies.select do |c|
        person_last = c.person.name.split.last&.downcase
        person_last == last_name && titles_match?(normalize_office_title(c.race.name), race_info)
      end

      return last_name_matches.first if last_name_matches.size == 1
    end

    nil
  end

  def titles_match?(a, b)
    return false unless a[:office_title] && b[:office_title]

    title_match = a[:office_title].downcase.include?(b[:office_title].downcase) ||
                  b[:office_title].downcase.include?(a[:office_title].downcase)

    # If both have district numbers, they must match
    if a[:district_number] && b[:district_number]
      title_match && a[:district_number] == b[:district_number]
    else
      title_match
    end
  end

  def store_endorsement(candidacy, endorsement, source_url)
    candidacy.with_lock do
      current = candidacy.reload.endorsements || []

      # Upsert: remove existing entry from same org, add new one
      current.reject! { |e| e["org_id"] == @organization.id }
      current << {
        "org_name" => @organization.name,
        "org_id" => @organization.id,
        "position" => endorsement["position"],
        "source_url" => source_url,
        "scraped_at" => Time.current.iso8601
      }

      candidacy.update!(endorsements: current)
    end
  end

  def log(message)
    puts message if @verbose
    Rails.logger.info("[VoterGuideScraperService] #{message}")
  end
end
