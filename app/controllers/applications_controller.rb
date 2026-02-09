class ApplicationsController < ApplicationController
  allow_unauthenticated_access
  rate_limit to: 5, within: 1.minute, only: :create, with: -> {
    redirect_to apply_path, alert: "Too many requests. Please try again later."
  }

  def new
    # Already authenticated? Skip to membership form
    if authenticated? && current_user.present?
      redirect_to membership_path
      return
    end

    @user = User.new
  end

  def create
    email = params[:email_address]&.strip&.downcase
    name = params[:name]&.strip

    # Validation
    if name.blank? || email.blank?
      @user = User.new(email_address: email, name: name)
      @user.errors.add(:name, "is required") if name.blank?
      @user.errors.add(:email_address, "is required") if email.blank?
      render :new, status: :unprocessable_entity
      return
    end

    unless params[:accept_tos] == "1"
      @user = User.new(email_address: email, name: name)
      @user.errors.add(:base, "You must accept the Terms of Service to continue.")
      render :new, status: :unprocessable_entity
      return
    end

    existing_user = User.find_by(email_address: email)

    if existing_user
      # Send magic link to resume — don't reveal account exists
      token = existing_user.generate_token_for(:magic_link)
      MagicLinkMailer.login_link(existing_user, token).deliver_later
      # Update name if blank
      existing_user.update(name: name) if existing_user.name.blank?
    else
      # Create new user (no password)
      user = User.new(email_address: email, name: name, accepted_tos_at: Time.current)
      if user.save
        # Create draft membership
        user.create_membership!(status: "draft")
        token = user.generate_token_for(:magic_link)
        MagicLinkMailer.login_link(user, token).deliver_later
      else
        @user = user
        render :new, status: :unprocessable_entity
        return
      end
    end

    session[:return_to_after_authenticating] = membership_url
    redirect_to magic_link_sent_path
  end
end
