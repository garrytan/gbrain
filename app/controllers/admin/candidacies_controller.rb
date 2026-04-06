class Admin::CandidaciesController < Admin::BaseController
  def create
    @election = Election.find(params[:election_id])
    race = @election.races.find(params[:candidacy][:race_id])

    person = Person.find_or_create_by!(name: params[:candidacy][:person_name].strip)
    if params[:candidacy][:party].present?
      person.update(party: params[:candidacy][:party])
    end

    @candidacy = race.candidacies.build(
      person: person,
      is_incumbent: params[:candidacy][:is_incumbent] == "1"
    )

    if @candidacy.save
      redirect_to admin_election_path(@election), notice: "Added #{person.name} to #{race}."
    else
      redirect_to admin_election_path(@election), alert: "Failed to add candidate: #{@candidacy.errors.full_messages.join(', ')}"
    end
  rescue ActiveRecord::RecordNotFound
    redirect_to admin_election_path(@election), alert: "Race not found."
  end

  def update
    @election = Election.find(params[:election_id])
    @candidacy = @election.candidacies.find(params[:id])

    ActiveRecord::Base.transaction do
      # If endorsing this candidate, reset others in the race first (DB enforces one per race)
      if candidacy_params[:gl_endorsement] == "endorsed"
        @candidacy.race.candidacies.where.not(id: @candidacy.id).update_all(gl_endorsement: :no_position)
      end
      @candidacy.update!(candidacy_params)
    end

    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.replace("candidacy_#{@candidacy.id}", partial: "admin/elections/candidacy_row", locals: { candidacy: @candidacy, election: @election }) }
      format.html { redirect_to admin_election_path(@election), notice: "Updated." }
    end
  rescue ActiveRecord::RecordInvalid, ActiveRecord::RecordNotUnique
    redirect_to admin_election_path(@election), alert: "Failed to update endorsement."
  end

  def generate_bio
    @election = Election.find(params[:election_id])
    @candidacy = @election.candidacies.find(params[:id])
    person = @candidacy.person

    bio_result = Timeout.timeout(30) do
      BallotpediaScraperService.new(verbose: false).enrich_person(person, candidacy: @candidacy)
    end

    @candidacy.reload
    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.replace("candidacy_#{@candidacy.id}", partial: "admin/elections/candidacy_row", locals: { candidacy: @candidacy, election: @election, bio_result: bio_result }) }
      format.html { redirect_to admin_election_path(@election) }
    end
  rescue Timeout::Error
    @candidacy.reload
    bio_result = { status: :error, message: "Timed out — try again" }
    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.replace("candidacy_#{@candidacy.id}", partial: "admin/elections/candidacy_row", locals: { candidacy: @candidacy, election: @election, bio_result: bio_result }) }
      format.html do
        flash[:alert] = "Bio generation timed out for #{@candidacy.person.name}."
        redirect_to admin_election_path(@election)
      end
    end
  end

  def destroy
    @election = Election.find(params[:election_id])
    @candidacy = @election.candidacies.find(params[:id])
    name = @candidacy.person.name

    respond_to do |format|
      format.turbo_stream do
        @candidacy.destroy!
        render turbo_stream: turbo_stream.remove("candidacy_#{@candidacy.id}")
      end
      format.html do
        @candidacy.destroy!
        redirect_to admin_election_path(@election), notice: "Removed #{name}."
      end
    end
  end

  private

  def candidacy_params
    params.require(:candidacy).permit(:gl_endorsement, :gl_reasoning, :bio)
  end
end
