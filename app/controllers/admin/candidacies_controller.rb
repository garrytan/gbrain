class Admin::CandidaciesController < Admin::BaseController
  def update
    @election = Election.find(params[:election_id])
    @candidacy = @election.candidacies.find(params[:id])

    if @candidacy.update(candidacy_params)
      respond_to do |format|
        format.turbo_stream { render turbo_stream: turbo_stream.replace("candidacy_#{@candidacy.id}", partial: "admin/elections/candidacy_row", locals: { candidacy: @candidacy }) }
        format.html { redirect_to admin_election_path(@election), notice: "Endorsement updated." }
      end
    else
      redirect_to admin_election_path(@election), alert: "Failed to update endorsement."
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
    params.require(:candidacy).permit(:gl_endorsement, :gl_reasoning)
  end
end
