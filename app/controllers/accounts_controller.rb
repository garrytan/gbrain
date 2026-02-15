class AccountsController < ApplicationController
  before_action :require_authentication

  def show
    @user = current_user
  end

  def update
    @user = current_user

    if @user.update(account_params)
      redirect_to account_path, notice: "Settings saved."
    else
      render :show, status: :unprocessable_entity
    end
  end

  def update_password
    @user = current_user

    # If user already has a password, require current password to change it
    if @user.password_digest.present?
      unless @user.authenticate(params[:current_password])
        @user.errors.add(:current_password, "is incorrect")
        render :show, status: :unprocessable_entity
        return
      end
    end

    if @user.update(password_params)
      redirect_to account_path, notice: @user.password_digest_previously_was.nil? ? "Password set." : "Password updated."
    else
      render :show, status: :unprocessable_entity
    end
  end

  private

  def account_params
    params.require(:user).permit(
      :name, :avatar, :x_handle, :threads_handle, :instagram_handle,
      :public_profile, :email_frequency
    )
  end

  def password_params
    params.require(:user).permit(:password, :password_confirmation)
  end
end
