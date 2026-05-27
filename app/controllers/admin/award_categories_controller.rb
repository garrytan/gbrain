class Admin::AwardCategoriesController < Admin::BaseController
  before_action :set_award
  before_action :set_category, only: %i[show edit update destroy]

  def index
    redirect_to admin_award_path(@award)
  end

  def show
    @nominees = @category.award_nominees.ordered
  end

  def new
    @category = @award.award_categories.new(position: @award.award_categories.maximum(:position).to_i + 1)
  end

  def create
    @category = @award.award_categories.new(category_params)
    if @category.save
      redirect_to admin_award_award_category_path(@award, @category), notice: "Category created."
    else
      render :new, status: :unprocessable_entity
    end
  end

  def edit; end

  def update
    if @category.update(category_params)
      redirect_to admin_award_award_category_path(@award, @category), notice: "Category updated."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def destroy
    @category.destroy
    redirect_to admin_award_path(@award), notice: "Category deleted."
  end

  private

  def set_award
    @award = Award.find(params[:award_id])
  end

  def set_category
    @category = @award.award_categories.find(params[:id])
  end

  def category_params
    params.require(:award_category).permit(:slug, :name, :description, :position)
  end
end
