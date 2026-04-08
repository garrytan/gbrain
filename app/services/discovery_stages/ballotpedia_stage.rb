module DiscoveryStages
  class BallotpediaStage < Base
    STATE_NAMES = { "CA" => "California" }.freeze

    def configured?
      WebSearchService.available?
    end

    private

    def execute
      states.each do |state|
        log "[Stage 2] Ballotpedia — #{state} #{year}"
        state_name = STATE_NAMES[state] || state

        indent do
          discover_urls(state_name)
          scrape_sources
        end
      end

      @stats[:status] = "ok"
      @stats[:summary] = "#{@stats[:urls_discovered]} discovered, #{@stats[:urls_scraped]} scraped → #{@stats[:races]} races, #{@stats[:candidates]} candidates, #{@stats[:measures]} measures"
    end

    def discover_urls(state_name)
      queries = [
        "#{state_name} elections #{year} site:ballotpedia.org",
        "#{state_name} ballot measures #{year} site:ballotpedia.org",
        "#{state_name} state legislature elections #{year} site:ballotpedia.org",
        "#{state_name} State Assembly elections #{year} site:ballotpedia.org",
        "#{state_name} State Senate elections #{year} site:ballotpedia.org",
        "#{state_name} Governor election #{year} site:ballotpedia.org",
        "#{state_name} congressional district elections #{year} site:ballotpedia.org",
        "#{state_name} statewide elections #{year} site:ballotpedia.org"
      ]

      # Use authoritative OCD place/county data instead of Jurisdiction table
      (OcdIdBuilder::CA_PLACES + OcdIdBuilder::EXTRA_CA_PLACES).uniq.each do |slug|
        city_name = slug.gsub("_", " ").split.map(&:capitalize).join(" ")
        queries << "#{city_name} #{state_name} elections #{year} site:ballotpedia.org"
      end

      OcdIdBuilder::CA_COUNTIES.each do |slug|
        county_name = slug.gsub("_", " ").split.map(&:capitalize).join(" ")
        queries << "#{county_name} County #{state_name} elections #{year} site:ballotpedia.org"
      end

      queries.each { |q| search_and_record(q) }
    end

    def search_and_record(query)
      log "[Stage 2] Searching: #{query}"

      result = WebSearchService.search(query, num_results: 5, include_content: false, include_domains: ["ballotpedia.org"])
      return unless result[:results].present?

      result[:results].each do |r|
        url = r[:url]
        next if url.blank? || DiscoverySource.exists?(url: url)

        DiscoverySource.create!(
          url: url, source_type: "ballotpedia", status: "active",
          metadata: { title: r[:title], discovered_at: Time.current.iso8601, search_query: query }
        )
        @stats[:urls_discovered] += 1
        @change_log << "New Ballotpedia URL: #{url}"
        log "[Stage 2] Discovered: #{url}"
      end
    rescue WebSearchService::Error => e
      log "[Stage 2] Search error: #{e.message}"
      @errors << "Ballotpedia search error: #{e.message}"
    end

    def scrape_sources
      sources = DiscoverySource.where(source_type: "ballotpedia").active
        .where("last_checked_at IS NULL OR last_checked_at < ?", DiscoverySource::RECHECK_INTERVAL.ago)
      log "[Stage 2] Scraping #{sources.count} Ballotpedia sources"

      scraper = BallotpediaScraperService.new(verbose: verbose_logging)

      sources.find_each do |source|
        scrape_source(scraper, source)
      end
    end

    def scrape_source(scraper, source)
      log "[Stage 2] Scraping: #{source.url}"
      result = scraper.process_url(source.url, verified: false, enrich: false)

      races_created = result[:races]&.count { |r| r[:import_status] == "created" } || 0
      candidates_created = result[:races]&.sum { |r| r[:candidates]&.count { |c| c[:import_status] == "created" } || 0 } || 0
      measures_created = result[:ballot_measures]&.count { |m| m[:import_status] == "created" } || 0

      @stats[:urls_scraped] += 1
      @stats[:races] += races_created
      @stats[:candidates] += candidates_created
      @stats[:measures] += measures_created

      was_previously_checked = source.last_checked_at.present?

      source.checked!(
        races_found: result[:races]&.size || 0,
        candidates_found: candidates_created,
        measures_found: result[:ballot_measures]&.size || 0,
        scrape_status: result[:status]
      )

      result[:races]&.each { |r| @change_log << "New race from Ballotpedia: #{r[:name]}" if r[:import_status] == "created" }
      result[:ballot_measures]&.each { |m| @change_log << "New measure from Ballotpedia: #{m[:identifier]}" if m[:import_status] == "created" }

      log "[Stage 2] Scraped #{source.url}: #{races_created} new races, #{candidates_created} new candidates, #{measures_created} new measures"
      @stats[:urls_rechecked] += 1 if was_previously_checked
    rescue => e
      log "[Stage 2] Error scraping #{source.url}: #{e.class}: #{e.message}"
      source.error!(e.message)
      @errors << "Ballotpedia scrape #{source.url}: #{e.message}"
    end
  end
end
