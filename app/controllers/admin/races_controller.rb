class Admin::RacesController < Admin::BaseController
  def create
    @election = Election.find(params[:election_id])
    preset = Race::RACE_PRESETS_BY_KEY[params[:race][:preset_key].to_s]
    return redirect_to admin_election_path(@election), alert: "Pick a race kind." unless preset

    district_number = params[:race][:district_number].presence&.to_i
    if preset[:needs_district] && (district_number.nil? || district_number < 1)
      return redirect_to admin_election_path(@election), alert: "#{preset[:label]} needs a district number (must be 1 or higher)."
    end

    jurisdiction_code = case preset[:scope]
    when :state  then "ca"
    when :county then params[:race][:county_slug].presence
    when :city   then params[:race][:place_slug].presence
    end
    if preset[:scope] != :state && jurisdiction_code.blank?
      return redirect_to admin_election_path(@election), alert: "Pick a #{preset[:scope]}."
    end
    jurisdiction_code = "ca_#{jurisdiction_code}" unless preset[:scope] == :state

    ocd_id = OcdIdBuilder.for_race(
      jurisdiction_code: jurisdiction_code,
      district_type: preset[:district_type],
      district_number: district_number
    )
    if ocd_id.blank?
      return redirect_to admin_election_path(@election), alert: "Could not build an OCD ID for that combination."
    end

    office_title = params[:race][:office_title].to_s.strip
    office_title = preset[:default_office_title] if office_title.blank?
    if office_title.blank?
      return redirect_to admin_election_path(@election), alert: "Office title is required."
    end

    office_base = OcdIdBuilder.jurisdiction_base(jurisdiction_code)
    # Race-side district_type drives OCD ID; Office row uses office_district_type when set
    # (City Council: race "council" / office "citywide" because Office::DISTRICT_TYPES
    # doesn't include "council").
    office_district_type = preset[:office_district_type] || preset[:district_type]
    office = ElectionImportService.find_or_create_office!(office_title, ocd_id: office_base, district_type: office_district_type)

    name = district_number ? "#{office_title} District #{district_number}" : office_title
    # Admin-created races skip the pending-review queue — the admin literally just typed
    # them in, so they're verified by the author. Bulk-imported races still go through
    # the verified=false → manual approval path.
    @race = @election.races.build(
      office: office,
      name: name,
      jurisdiction: office.jurisdiction_display || OcdIdBuilder.jurisdiction_name_from_ocd_id(office_base) || "Unknown",
      race_type: params[:race][:race_type].presence || "general",
      status: "upcoming",
      district_type: preset[:district_type],
      district_number: district_number,
      ocd_id: ocd_id,
      verified: true
    )

    if @race.save
      redirect_to admin_election_path(@election), notice: "Race created: #{@race}."
    else
      redirect_to admin_election_path(@election), alert: "Failed to create race: #{@race.errors.full_messages.join(', ')}"
    end
  end

  def update
    @election = Election.find(params[:election_id])
    @race = @election.races.find(params[:id])

    if params[:race][:office_name].present?
      office_name = params[:race][:office_name].strip
      # Find or create office by OCD ID (authoritative). Inherit the OCD base from
      # the existing office, or default to SF if none. Jurisdiction FK is kept as
      # compatibility-only (not used for display).
      existing_office = @race.office
      ocd_base = existing_office&.ocd_id || OcdIdBuilder.jurisdiction_base("ca_sf")
      office = Office.find_by(title: office_name, ocd_id: ocd_base) ||
               ElectionImportService.find_or_create_office!(office_name, ocd_id: ocd_base)
      @race.office = office
      @race.jurisdiction = office.jurisdiction_display || "Unknown"
      district_num = params[:race][:district_number].presence&.to_i || @race.district_number
      @race.name = district_num.present? ? "#{office_name} District #{district_num}" : office_name
      @race.district_number = district_num
    end

    @race.race_type = params[:race][:race_type] if params[:race][:race_type].present?

    if @race.save
      redirect_to admin_election_path(@election), notice: "Updated race: #{@race}."
    else
      redirect_to admin_election_path(@election), alert: "Failed to update race: #{@race.errors.full_messages.join(', ')}"
    end
  end

  def approve
    @election = Election.find(params[:election_id])
    @race = @election.races.find(params[:id])
    @race.update!(verified: true)

    # Auto-enrich unenriched candidates
    auto_enrich_race(@race)
    # Auto-import voter guide endorsements
    VoterGuideImportJob.perform_later(@election.id)

    respond_to do |format|
      format.turbo_stream do
        races = @election.races.verified.includes(candidacies: :person).order(:name)
        ballot_measures = @election.ballot_measures.verified.by_identifier
        render turbo_stream: [
          turbo_stream.remove("pending_race_#{@race.id}"),
          turbo_stream.append("verified_races",
            partial: "admin/elections/race_card",
            locals: { race: @race, election: @election }),
          turbo_stream.update("enrichment-actions",
            partial: "admin/elections/enrichment_buttons",
            locals: { election: @election, races: races, ballot_measures: ballot_measures })
        ]
      end
      format.html { redirect_to admin_election_path(@election), notice: "Approved race: #{@race}." }
    end
  end

  def reject
    @election = Election.find(params[:election_id])
    @race = @election.races.find(params[:id])
    name = @race.to_s

    respond_to do |format|
      format.turbo_stream do
        @race.destroy!
        render turbo_stream: turbo_stream.remove("pending_race_#{@race.id}")
      end
      format.html do
        @race.destroy!
        redirect_to admin_election_path(@election), notice: "Rejected race: #{name}."
      end
    end
  end

  def set_endorsement
    @election = Election.find(params[:election_id])
    @race = @election.races.find(params[:id])
    candidacy_id = params[:endorsed_candidacy_id].presence
    reasoning = params[:gl_reasoning].presence

    ActiveRecord::Base.transaction do
      # Reset all candidacies in this race
      @race.candidacies.update_all(gl_endorsement: :no_position, gl_reasoning: nil)

      # Set the endorsed candidate if one was picked
      if candidacy_id
        candidacy = @race.candidacies.find(candidacy_id)
        candidacy.update!(gl_endorsement: :endorsed, gl_reasoning: reasoning)
      end
    end

    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: turbo_stream.replace("race_#{@race.id}",
          partial: "admin/elections/race_card",
          locals: { race: @race.reload, election: @election })
      end
      format.html { redirect_to admin_election_path(@election), notice: "Endorsement updated." }
    end
  rescue ActiveRecord::RecordNotFound
    redirect_to admin_election_path(@election), alert: "Candidate not found."
  rescue ActiveRecord::RecordNotUnique
    redirect_to admin_election_path(@election), alert: "Endorsement conflict — please try again."
  end

  private

  def auto_enrich_race(race)
    # Skip if an enrichment run is already active for this election
    return if race.election.enrichment_runs.where(status: %w[pending generating]).exists?

    unenriched = race.candidacies.where(bio: nil).where(bio_status: [nil, "failed"])
    return if unenriched.empty?

    run = race.election.enrichment_runs.create!(status: "pending", total_count: unenriched.size)
    unenriched.update_all(enrichment_run_id: run.id, bio_status: "pending")
    EnrichmentRunJob.perform_later(run.id)
  end

  public

  def destroy
    @election = Election.find(params[:election_id])
    @race = @election.races.find(params[:id])
    name = @race.to_s

    respond_to do |format|
      format.turbo_stream do
        @race.destroy!
        render turbo_stream: turbo_stream.remove("race_#{@race.id}")
      end
      format.html do
        @race.destroy!
        redirect_to admin_election_path(@election), notice: "Removed race: #{name}."
      end
    end
  end
end
