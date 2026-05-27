class BallotsController < ApplicationController
  before_action :require_authentication
  before_action :require_member
  before_action :load_award
  before_action :load_categories_and_votes

  # Landing: redirect into the wizard at the first unanswered category,
  # OR render confirmation if the ballot is complete, OR render closed if
  # voting is outside the window.
  def show
    if !@award.voting_open? && !ballot_complete?
      render :closed and return
    end

    if ballot_complete?
      render :confirmation and return
    end

    next_cat = first_unanswered_category || @categories.first
    redirect_to category_award_ballot_path(@award.year, next_cat.slug)
  end

  # GET /awards/:year/ballot/categories/:slug — single-category wizard step
  def category
    @category = @categories.find { |c| c.slug == params[:category_slug] }
    raise ActiveRecord::RecordNotFound unless @category

    if !@award.voting_open?
      render :closed and return
    end

    @position = @categories.index(@category) + 1
    @total = @categories.size
    @prev_category = @position > 1 ? @categories[@position - 2] : nil
    @next_category = @position < @total ? @categories[@position] : nil
    @selected_vote = @my_votes[@category.id]
    @is_last = @next_category.nil?
  end

  # PATCH /awards/:year/ballot/categories/:slug — save selection, advance
  def update_category
    @category = @categories.find { |c| c.slug == params[:category_slug] }
    raise ActiveRecord::RecordNotFound unless @category

    if !@award.voting_open?
      render :closed and return
    end

    nominee_id = params[:nominee_id].to_i
    nominee = @category.award_nominees.find { |n| n.id == nominee_id } if nominee_id > 0

    unless nominee
      flash.now[:alert] = "Please select one nominee before continuing."
      @position = @categories.index(@category) + 1
      @total = @categories.size
      @prev_category = @position > 1 ? @categories[@position - 2] : nil
      @next_category = @position < @total ? @categories[@position] : nil
      @selected_vote = @my_votes[@category.id]
      @is_last = @next_category.nil?
      render :category, status: :unprocessable_entity and return
    end

    vote = AwardVote.find_or_initialize_by(user: current_user, award_category: @category)
    vote.award_nominee = nominee
    vote.save!

    # Reload votes; if every category now has a vote, send to confirmation
    @my_votes = AwardVote.where(user: current_user, award_category_id: @categories.map(&:id))
                        .index_by(&:award_category_id)

    if ballot_complete?
      redirect_to award_ballot_path(@award.year), notice: "Ballot received. Thank you for voting."
    else
      next_cat = first_unanswered_category || @categories.first
      redirect_to category_award_ballot_path(@award.year, next_cat.slug)
    end
  end

  # Legacy single-page submit kept for the rare "submit all at once" path.
  # The new wizard saves per-category; this is invoked only if a client posts
  # a full `selections` hash to the ballot root.
  def create
    if !@award.voting_open?
      render :closed and return
    end

    if ballot_complete?
      redirect_to award_ballot_path(@award.year), notice: "Your ballot has already been recorded." and return
    end

    selections = (params[:selections] || {}).to_unsafe_h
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
      # Redirect into the wizard at the first missing category
      first_missing = @categories.find { |c| !resolved.key?(c.id) }
      redirect_to category_award_ballot_path(@award.year, first_missing.slug),
                  alert: "Please vote in every category. Missing: #{missing.join(", ")}." and return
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

  def ballot_complete?
    @my_votes.size == @categories.size
  end

  def first_unanswered_category
    @categories.find { |c| !@my_votes.key?(c.id) }
  end
end
