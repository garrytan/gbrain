class AccountsController < ApplicationController
  before_action :require_authentication

  def show
    @user = Current.user
  end

  def update
    @user = Current.user

    if @user.update(account_params)
      redirect_to account_path, notice: "Settings saved."
    else
      render :show, status: :unprocessable_entity
    end
  end

  def update_password
    @user = Current.user

    if @user.provider.present?
      redirect_to account_path, alert: "Password cannot be changed for OAuth accounts."
      return
    end

    unless @user.authenticate(params[:current_password])
      @user.errors.add(:current_password, "is incorrect")
      render :show, status: :unprocessable_entity
      return
    end

    if @user.update(password_params)
      redirect_to account_path, notice: "Password updated."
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
