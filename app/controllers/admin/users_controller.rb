class Admin::UsersController < Admin::BaseController
  def index
    users = User.order(created_at: :desc)

    if params[:status].present?
      users = users.where(verification_status: params[:status])
    end

    @page = (params[:page] || 1).to_i
    @per_page = 20
    @total_count = users.count
    @total_pages = (@total_count / @per_page.to_f).ceil
    @users = users.offset((@page - 1) * @per_page).limit(@per_page)
  end

  def show
    @user = User.find(params[:id])
    @donation_receipts = @user.donation_receipts.order(created_at: :desc)
    @recent_comments = @user.comments.includes(:post).order(created_at: :desc).limit(10)
  end

  def edit
    @user = User.find(params[:id])
  end

  def update
    @user = User.find(params[:id])

    if @user.update(user_params)
      redirect_to admin_user_path(@user), notice: "User updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def verify
    @user = User.find(params[:id])
    @user.update!(verification_status: "verified")
    redirect_to admin_user_path(@user), notice: "User has been verified."
  end

  def unverify
    @user = User.find(params[:id])
    @user.update!(verification_status: "unverified")
    redirect_to admin_user_path(@user), notice: "User verification has been revoked."
  end

  private

  def user_params
    params.require(:user).permit(:name, :admin, :verification_status)
  end
end
