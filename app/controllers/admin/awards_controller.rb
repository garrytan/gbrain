class Admin::AwardsController < Admin::BaseController
  before_action :set_award, only: %i[show edit update destroy tallies]

  def index
    @awards = Award.order(year: :desc)
    @ballot_counts = AwardVote.joins(award_category: :award)
                              .group("awards.id", :user_id)
                              .count
                              .keys
                              .group_by(&:first)
                              .transform_values(&:size)
  end

  def show
    redirect_to tallies_admin_award_path(@award)
  end

  def new
    @award = Award.new(opens_at: Time.zone.now.beginning_of_day, closes_at: 30.days.from_now)
  end

  def create
    @award = Award.new(award_params)
    if @award.save
      redirect_to admin_award_path(@award), notice: "Award created."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit; end

  def update
    if @award.update(award_params)
      redirect_to admin_award_path(@award), notice: "Award updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @award.destroy
    redirect_to admin_awards_path, notice: "Award deleted."
  end

  def tallies
    @categories = @award.award_categories.includes(:award_nominees).ordered
    @tally = AwardVote.joins(:award_category)
                     .where(award_categories: { award_id: @award.id })
                     .group(:award_category_id, :award_nominee_id)
                     .count
    @ballot_count = AwardVote.joins(:award_category)
                            .where(award_categories: { award_id: @award.id })
                            .distinct.count(:user_id)
    @approved_member_count = User.joins(:membership).where(memberships: { status: "active" }).count
  end

  private

  def set_award
    @award = Award.find(params[:id])
  end

  def award_params
    params.require(:award).permit(:year, :name, :tagline, :opens_at, :closes_at)
  end
end
