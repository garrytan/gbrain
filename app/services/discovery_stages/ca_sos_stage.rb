module DiscoveryStages
  class CaSosStage < Base
    def configured?
      states.include?("CA")
    end

    private

    def execute
      log "[Stage 4] CA Secretary of State"

      service = CaSosService.new
      election = find_or_create_election_for_year(year)
      unless election
        log "[Stage 4] Year #{year} is outside election import window — skipping"
        @stats[:status] = "ok"
        @stats[:summary] = "Year #{year} out of window"
        return
      end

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
              election: election, identifier: identifier, title: m[:name],
              jurisdiction_code: group[:jurisdiction_code],
              yes_votes: m[:yes_votes], no_votes: m[:no_votes],
              yes_pct: m[:yes_pct], no_pct: m[:no_pct],
              verified: false,
              data_sources: { "ca_sos" => { discovered_at: Time.current.iso8601, scope: group[:label] } }
            )
            @stats[:measures] += 1 if measure.previously_new_record?
            log "[Stage 4] #{identifier}: #{m[:name]} (#{group[:label]})"
          rescue => e
            log "[Stage 4] Error: #{e.class}: #{e.message}"
            @errors << "CA SOS #{m[:number]}: #{e.message}"
          end
        end
      end

      record_discovery_source!(
        url: "https://api.sos.ca.gov/returns/ballot-measures",
        source_type: "ca_sos",
        metadata: { statewide: measures.size, sf: sf_measures.size }
      )

      @stats[:status] = "ok"
      @stats[:summary] = "#{@stats[:measures]} measures"
    end
  end
end
