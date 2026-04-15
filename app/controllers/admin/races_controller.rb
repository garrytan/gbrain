class Admin::RacesController < Admin::BaseController
  def create
    @election = Election.find(params[:election_id])
    office = Office.find(params[:race][:office_id])

    name = if params[:race][:district_number].present?
      "#{office.title} District #{params[:race][:district_number]}"
    else
      office.title
    end

    @race = @election.races.build(
      office: office,
      name: name,
      jurisdiction: office.jurisdiction_display || "Unknown",
      race_type: params[:race][:race_type],
      status: "upcoming",
      district_number: params[:race][:district_number].presence&.to_i
    )

    if @race.save
      redirect_to admin_election_path(@election), notice: "Race created: #{@race}."
    else
      redirect_to admin_election_path(@election), alert: "Failed to create race: #{@race.errors.full_messages.join(', ')}"
    end
  rescue ActiveRecord::RecordNotFound
    redirect_to admin_election_path(@election), alert: "Office not found."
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
