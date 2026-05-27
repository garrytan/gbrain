class BallotsController < ApplicationController
  before_action :require_authentication
  before_action :require_member
  before_action :load_award
  before_action :load_categories_and_votes

  def show
    @ballot_complete = @my_votes.size == @categories.size
    if !@award.voting_open? && !@ballot_complete
      render :closed
    elsif @ballot_complete
      render :confirmation
    end
  end

  def create
    if !@award.voting_open?
      render :closed and return
    end

    if @ballot_complete = (@my_votes.size == @categories.size)
      redirect_to award_ballot_path(@award.year), notice: "Your ballot has already been recorded." and return
    end

    selections = (params[:selections] || {}).to_unsafe_h

    # All-or-nothing: validate every category has a valid nominee BEFORE any
    # DB writes. Mirrors the Replit prototype (one "Cast Ballot" click for
    # all categories) and prevents accidental partial saves.
    resolved = {}
    missing = []
    @categories.each do |cat|
      nominee_id = selections[cat.id.to_s].to_i
      nominee = cat.award_nominees.find { |n| n.id == nominee_id } if nominee_id > 0
      if nominee
        resolved[cat.id] = nominee
      else
        missing << cat.name
      end
    end

    if missing.any?
      flash.now[:alert] = "Please vote in every category. Missing: #{missing.join(", ")}."
      @ballot_complete = false
      render :show, status: :unprocessable_entity and return
    end

    AwardVote.transaction do
      @categories.each do |cat|
        vote = AwardVote.find_or_initialize_by(user: current_user, award_category: cat)
        vote.award_nominee = resolved[cat.id]
        vote.save!
      end
    end

    redirect_to award_ballot_path(@award.year), notice: "Ballot received. Thank you for voting."
  end

  private

  def load_award
    @award = Award.find_by(year: params[:award_year])
    raise ActiveRecord::RecordNotFound unless @award
  end

  def load_categories_and_votes
    @categories = @award.award_categories.includes(:award_nominees).ordered.to_a
    @my_votes = AwardVote.where(user: current_user, award_category_id: @categories.map(&:id))
                        .index_by(&:award_category_id)
  end
end
