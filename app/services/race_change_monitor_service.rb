# Monitors tracked races for candidate withdrawals and new entries via Exa news search.
#
# Usage:
#   RaceChangeMonitorService.new(verbose: true).monitor!
#   RaceChangeMonitorService.new.monitor!(election: Election.find(57))
class RaceChangeMonitorService
  include VerboseLogging

  def initialize(verbose: false)
    self.verbose_logging = verbose
  end

  # Check all upcoming elections (or a specific one) for candidate changes.
  #
  # @param election [Election, nil] specific election to check, or nil for all upcoming
  # @param since [Date, nil] only look for news after this date (default: 4 days ago)
  # @return [Hash] { races_checked:, alerts_created:, errors: [] }
  def monitor!(election: nil, since: nil)
    since ||= 4.days.ago.to_date
    elections = election ? [election] : Election.upcoming
    results = { races_checked: 0, alerts_created: 0, errors: [] }

    elections.each do |el|
      races = el.races.verified.where(status: %w[filing_open upcoming]).includes(candidacies: :person)

      log "[RaceChangeMonitorService] Checking #{el.name}: #{races.size} races"

      indent do
        races.each do |race|
          results[:races_checked] += 1
          alerts = check_race(race, since: since)
          results[:alerts_created] += alerts.size
        rescue => e
          log "[RaceChangeMonitorService] Error checking #{race.name}: #{e.class}: #{e.message}"
          results[:errors] << { race_id: race.id, error: "#{e.class}: #{e.message}" }
        end
      end
    end

    log "[RaceChangeMonitorService] Complete: #{results[:races_checked]} races checked, #{results[:alerts_created]} alerts created"
    results
  end

  private

  # Check a single race for candidate changes.
  #
  # @param race [Race] race to check
  # @param since [Date] only look for news after this date
  # @return [Array<RaceChangeAlert>] created alerts
  def check_race(race, since:)
    alerts = []

    # Search for new entries into this race
    entry_results = search_new_entries(race, since: since)
    # Search for withdrawals from this race
    withdrawal_results = search_withdrawals(race, since: since)

    all_results = entry_results + withdrawal_results
    return alerts if all_results.empty?

    # Extract structured changes via Haiku (may include cross-race changes)
    changes = extract_changes(race, all_results)

    changes.each do |change|
      # Resolve target race — cross-race changes specify a different race_name
      target_race = if change["race_name"].present?
        race.election.races.find_by("LOWER(name) = ?", change["race_name"].downcase)
      else
        race
      end
      next unless target_race

      alert = create_alert(target_race, change)
      alerts << alert if alert
    end

    if alerts.any?
      log "[RaceChangeMonitorService] #{race.name}: #{alerts.size} changes detected"
    end

    alerts
  end

  def search_new_entries(race, since:)
    state = state_context(race)
    query = %(#{state} "#{race.name}" "entered the race" OR "announced candidacy" OR "filed to run" OR "qualified for" #{race.election.date.year})
    search_exa(query, since: since)
  end

  def search_withdrawals(race, since:)
    candidates = race.candidacies.active.includes(:person).map { |c| c.person.name }
    return [] if candidates.empty?

    state = state_context(race)

    # Batch candidate names into one query to reduce API calls
    name_clause = candidates.map { |n| %("#{n}") }.join(" OR ")
    query = %(#{name_clause} withdrew OR "dropped out" OR "suspended campaign" #{state} "#{race.name}" #{race.election.date.year})

    # Exa has a query length limit; if too many candidates, split
    if query.length > 500
      candidates.flat_map do |name|
        q = %("#{name}" withdrew OR "dropped out" OR "suspended campaign" #{state} "#{race.name}" #{race.election.date.year})
        search_exa(q, since: since)
      end
    else
      search_exa(query, since: since)
    end
  end

  def search_exa(query, since:)
    return [] unless WebSearchService.available?

    result = WebSearchService.search(
      query,
      num_results: 3,
      include_content: true,
      category: "news",
      start_date: since
    )

    result[:results] || []
  rescue WebSearchService::Error => e
    log "[RaceChangeMonitorService] Exa search error: #{e.message}"
    []
  end

  # Use Haiku to extract structured change events from news articles.
  #
  # @param race [Race] the race being checked
  # @param search_results [Array<Hash>] Exa search results with :title, :url, :content
  # @return [Array<Hash>] extracted changes
  def extract_changes(race, search_results)
    return [] if search_results.empty?

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    candidates_context = race.candidacies.active.includes(:person).map { |c|
      "- #{c.person.name} (#{c.person.party || 'unknown party'})"
    }.join("\n")

    articles_text = search_results.map { |r|
      "Source: #{r[:url]}\nTitle: #{r[:title]}\n#{r[:content].to_s.truncate(1500)}"
    }.join("\n\n---\n\n")

    state = state_context(race)

    system_prompt = <<~SYSTEM
      You are analyzing news articles about a California political race to detect candidate status changes.

      Primary race: #{race.name} (#{state})
      Election: #{race.election.name} (#{race.election.date})

      Current candidates in this race:
      #{candidates_context.presence || "(none tracked yet)"}

      Look for two types of changes:
      1. "withdrawal" — a candidate has withdrawn, dropped out, or suspended their campaign
      2. "new_entry" — a NEW candidate has entered, filed for, or announced their candidacy for this specific race

      IMPORTANT: Only report changes for CALIFORNIA races. Ignore articles about races in other states even if the district number matches. For example, "U.S. House District 48" in Florida is NOT the same as California's District 48.

      If articles mention candidate changes for OTHER California races (not #{race.name}), report those too — set the race_name field to the correct race name (e.g. "U.S. House District 23"). Omit race_name for changes to the primary race.

      For each change, include the source_urls of the specific article(s) that support it. Only include URLs that directly mention the change.

      Only report changes you are confident about based on the article content. Do not report speculation or rumors.
      Only report each person once even if mentioned in multiple articles.
    SYSTEM

    tool = {
      name: "report_candidate_changes",
      description: "Report detected candidate status changes for California races.",
      input_schema: {
        type: "object",
        properties: {
          changes: {
            type: "array",
            items: {
              type: "object",
              required: %w[change_type person_name evidence_summary confidence source_urls],
              properties: {
                change_type: { type: "string", enum: %w[withdrawal new_entry] },
                person_name: { type: "string", description: "Full name of the candidate" },
                race_name: { type: "string", description: "Race name if different from the primary race (e.g. 'U.S. House District 23'). Omit for the primary race." },
                evidence_summary: { type: "string", description: "One sentence summary of the evidence" },
                confidence: { type: "string", enum: %w[high medium low] },
                source_urls: { type: "array", items: { type: "string" }, description: "URLs of the specific source articles supporting this change" }
              }
            }
          }
        }
      }
    }

    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: "Analyze these articles for candidate changes in the #{race.name} race:\n\n#{articles_text}" }],
      tools: [tool],
      tool_choice: { type: "tool", name: "report_candidate_changes" },
      max_tokens: 2048
    )

    tool_use = response[:tool_use]&.first
    return [] unless tool_use

    extracted = tool_use[:input].deep_stringify_keys
    changes = extracted["changes"] || []

    # Fallback: if Haiku didn't return source_urls for a change, attach all
    all_source_urls = search_results.map { |r| r[:url] }.compact
    changes.each { |c| c["source_urls"] = c["source_urls"].presence || all_source_urls }

    log "[RaceChangeMonitorService] Haiku extracted #{changes.size} changes for #{race.name}"
    changes
  end

  # Create a RaceChangeAlert, deduping against existing pending alerts.
  #
  # @param race [Race] the race
  # @param change [Hash] extracted change data
  # @return [RaceChangeAlert, nil] created alert or nil if duplicate
  def create_alert(race, change)
    # Skip new_entry if person is already a candidate in this race
    if change["change_type"] == "new_entry"
      already_candidate = race.candidacies.active.includes(:person).any? { |c|
        names_match?(c.person.name, change["person_name"])
      }
      if already_candidate
        log "[RaceChangeMonitorService] Skipping #{change['person_name']} — already a candidate in #{race.name}"
        return nil
      end
    end

    # Try to match person to existing candidacy/person
    candidacy = nil
    person = nil

    return nil if change["person_name"].blank?

    if change["change_type"] == "withdrawal"
      candidacy = race.candidacies.active.includes(:person).detect { |c|
        names_match?(c.person.name, change["person_name"])
      }
      person = candidacy&.person
    else
      person = Person.where("LOWER(name) = ?", change["person_name"].downcase).first
    end

    alert = RaceChangeAlert.find_or_initialize_by(
      race: race,
      change_type: change["change_type"],
      person_name: change["person_name"],
      status: "pending"
    )

    return nil if alert.persisted? # already exists

    alert.assign_attributes(
      election: race.election,
      candidacy: candidacy,
      person: person,
      evidence_summary: change["evidence_summary"],
      source_urls: change["source_urls"] || [],
      confidence: change["confidence"],
      detected_at: Time.current
    )

    alert.save!
    alert
  rescue ActiveRecord::RecordNotUnique
    nil # race condition on unique index, safe to ignore
  end

  def state_context(race)
    if race.ocd_id.present? && race.ocd_id.match?(%r{state:ca\b})
      "California"
    elsif race.jurisdiction.present? && race.jurisdiction != "United States"
      race.jurisdiction
    else
      "California"
    end
  end

  def names_match?(db_name, extracted_name)
    return false if db_name.blank? || extracted_name.blank?
    db_name.downcase.strip == extracted_name.downcase.strip
  end
end
