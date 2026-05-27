class Admin::AwardNomineesController < Admin::BaseController
  before_action :set_award
  before_action :set_category
  before_action :set_nominee, only: %i[edit update destroy]

  def new
    @nominee = @category.award_nominees.new(
      position: @category.award_nominees.maximum(:position).to_i + 1
    )
  end

  def create
    @nominee = @category.award_nominees.new(nominee_params)
    if @nominee.save
      redirect_to admin_award_award_category_path(@award, @category), notice: "Nominee added."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit; end

  def update
    if @nominee.update(nominee_params)
      redirect_to admin_award_award_category_path(@award, @category), notice: "Nominee updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @nominee.destroy
    redirect_to admin_award_award_category_path(@award, @category), notice: "Nominee deleted."
  end

  private

  def set_award
    @award = Award.find(params[:award_id])
  end

  def set_category
    @category = @award.award_categories.find(params[:award_category_id])
  end

  def set_nominee
    @nominee = @category.award_nominees.find(params[:id])
  end

  def nominee_params
    params.require(:award_nominee).permit(
      :slug, :name, :tagline, :expanded_bio, :link_url, :link_label,
      :photo_source_url, :photo_scale, :photo_position, :video_id, :position, :photo
    )
  end
end
