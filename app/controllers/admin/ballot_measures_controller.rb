class Admin::BallotMeasuresController < Admin::BaseController
  def create
    @election = Election.find(params[:election_id])
    @ballot_measure = @election.ballot_measures.build(ballot_measure_create_params)

    if @ballot_measure.save
      redirect_to admin_election_path(@election), notice: "Created ballot measure: #{@ballot_measure.identifier}."
    else
      redirect_to admin_election_path(@election), alert: "Failed to create ballot measure: #{@ballot_measure.errors.full_messages.join(', ')}"
    end
  end

  def update
    @election = Election.find(params[:election_id])
    @ballot_measure = @election.ballot_measures.find(params[:id])

    if @ballot_measure.update(ballot_measure_params)
      respond_to do |format|
        format.turbo_stream { render turbo_stream: turbo_stream.replace("ballot_measure_#{@ballot_measure.id}", partial: "admin/elections/ballot_measure_row", locals: { ballot_measure: @ballot_measure, election: @election }) }
        format.html { redirect_to admin_election_path(@election), notice: "Position updated." }
      end
    else
      redirect_to admin_election_path(@election), alert: "Failed to update position."
    end
  end

  def generate_summary
    @election = Election.find(params[:election_id])
    @ballot_measure = @election.ballot_measures.find(params[:id])

    summary_result = Timeout.timeout(30) do
      BallotpediaScraperService.new(verbose: false).enrich_measure(@ballot_measure)
    end

    @ballot_measure.reload
    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.replace("ballot_measure_#{@ballot_measure.id}", partial: "admin/elections/ballot_measure_row", locals: { ballot_measure: @ballot_measure, election: @election, summary_result: summary_result }) }
      format.html { redirect_to admin_election_path(@election) }
    end
  rescue Timeout::Error
    @ballot_measure.reload
    summary_result = { status: :error, message: "Timed out — try again" }
    respond_to do |format|
      format.turbo_stream { render turbo_stream: turbo_stream.replace("ballot_measure_#{@ballot_measure.id}", partial: "admin/elections/ballot_measure_row", locals: { ballot_measure: @ballot_measure, election: @election, summary_result: summary_result }) }
      format.html do
        flash[:alert] = "Summary generation timed out for #{@ballot_measure.identifier}."
        redirect_to admin_election_path(@election)
      end
    end
  end

  def approve
    @election = Election.find(params[:election_id])
    @ballot_measure = @election.ballot_measures.find(params[:id])
    @ballot_measure.update!(verified: true)

    respond_to do |format|
      format.turbo_stream do
        render turbo_stream: [
          turbo_stream.remove("pending_measure_#{@ballot_measure.id}"),
          turbo_stream.append("verified_measures",
            partial: "admin/elections/ballot_measure_row",
            locals: { ballot_measure: @ballot_measure, election: @election })
        ]
      end
      format.html { redirect_to admin_election_path(@election), notice: "Approved measure: #{@ballot_measure.identifier}." }
    end
  end

  def reject
    @election = Election.find(params[:election_id])
    @ballot_measure = @election.ballot_measures.find(params[:id])
    identifier = @ballot_measure.identifier

    respond_to do |format|
      format.turbo_stream do
        @ballot_measure.destroy!
        render turbo_stream: turbo_stream.remove("pending_measure_#{@ballot_measure.id}")
      end
      format.html do
        @ballot_measure.destroy!
        redirect_to admin_election_path(@election), notice: "Rejected measure: #{identifier}."
      end
    end
  end

  def destroy
    @election = Election.find(params[:election_id])
    @ballot_measure = @election.ballot_measures.find(params[:id])

    respond_to do |format|
      format.turbo_stream do
        @ballot_measure.destroy!
        render turbo_stream: turbo_stream.remove("ballot_measure_#{@ballot_measure.id}")
      end
      format.html do
        @ballot_measure.destroy!
        redirect_to admin_election_path(@election), notice: "Deleted #{@ballot_measure.identifier}."
      end
    end
  end

  private

  def ballot_measure_params
    params.require(:ballot_measure).permit(:gl_position, :gl_reasoning, :plain_english_summary, :status)
  end

  def ballot_measure_create_params
    params.require(:ballot_measure).permit(:identifier, :title, :jurisdiction_id, :measure_type, :status, :placed_by, :official_summary, :ballotpedia_url)
  end
end
