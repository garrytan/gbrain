module DiscoveryStages
  class SfElectionsStage < Base
    def configured?
      states.include?("CA")
    end

    private

    def execute
      log "[Stage 3] SF Elections SODA — #{year}"

      service = SfElectionsService.new
      election = find_or_create_election_for_year(year)
      unless election
        log "[Stage 3] Year #{year} is outside election import window — skipping"
        @stats[:status] = "ok"
        @stats[:summary] = "Year #{year} out of window"
        return
      end
      props = service.fetch_ballot_props(year)

      if props.empty?
        log "[Stage 3] No ballot props found"
        @stats[:status] = "ok"
        @stats[:summary] = "No data for #{year}"
        return
      end

      indent do
        props.each do |p|
          identifier = "Prop #{p[:letter]}"
          measure = ElectionImportService.import_ballot_measure(
            election: election, identifier: identifier, title: p[:title],
            jurisdiction_code: "ca_sf",
            result: p[:passed] ? "passed" : "failed",
            yes_votes: p[:yes_votes], no_votes: p[:no_votes],
            yes_pct: p[:yes_pct], no_pct: p[:no_pct],
            measure_type: p[:kind], placed_by: p[:placed_by],
            verified: false,
            data_sources: { "sf_elections" => { discovered_at: Time.current.iso8601, year: year } }
          )
          @stats[:measures] += 1 if measure.previously_new_record?
          log "[Stage 3] #{identifier}: #{p[:title]}"
        end
      end

      record_discovery_source!(
        url: "https://data.sfgov.org/resource/#{SfElectionsService::BALLOT_PROPS_DATASET}.json?year=#{year}",
        source_type: "sf_soda",
        metadata: { year: year, props_found: props.size }
      )

      @stats[:status] = "ok"
      @stats[:summary] = "#{@stats[:measures]} measures"
    end
  end
end
