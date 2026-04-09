class RegistrationsController < ApplicationController
  include IdentityBlockCheckable
  allow_unauthenticated_access only: %i[new create]
  rate_limit to: 10, within: 3.minutes, only: :create, with: -> { redirect_to new_registration_path, alert: "Try again later." }

  def new
    if params[:email].present?
      @user = User.find_by(email_address: params[:email].strip.downcase)
      @user ||= User.new(email_address: params[:email])
      @completing_signup = @user.persisted? && @user.needs_password?
    else
      @user = User.new
      @completing_signup = false
    end
  end

  def create
    email = user_params[:email_address]&.strip&.downcase
    @user = User.find_by(email_address: email) if email.present?

    if @user&.needs_password?
      # Completing signup for existing email-only user (or discovered user)
      @user.completing_signup!
      @user.assign_attributes(user_params.except(:email_address))
      # Clear discovered flags — user is now a real member
      if @user.discovered?
        @user.discovered_via = nil
        @user.discovered_at = nil
        @user.force_password_reset = false
        @user.email_frequency = User::DEFAULT_EMAIL_FREQUENCY
      end
      @completing_signup = true

      if @user.save
        if identity_block_enforced?(@user)
          redirect_to after_authentication_url
          return
        end
        start_new_session_for @user
        redirect_to after_authentication_url, notice: "Welcome to Garry's List!"
      else
        render :new, status: :unprocessable_entity
      end
    else
      # New user signup
      @user = User.new(user_params)
      @user.signup_metadata = build_signup_metadata(source: "direct")
      @user.completing_signup!
      @completing_signup = false

      if @user.save
        if identity_block_enforced?(@user)
          redirect_to after_authentication_url
          return
        end
        start_new_session_for @user
        redirect_to after_authentication_url, notice: "Welcome to Garry's List!"
      else
        render :new, status: :unprocessable_entity
      end
    end
  end

  private

  def user_params
    params.require(:user).permit(:email_address, :password, :name, :zip_code)
  end
end
