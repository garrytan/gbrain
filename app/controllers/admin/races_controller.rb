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
      jurisdiction: office.jurisdiction.name,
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

  def approve
    @election = Election.find(params[:election_id])
    @race = @election.races.find(params[:id])
    @race.update!(verified: true)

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
