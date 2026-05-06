class ApplicationsController < ApplicationController
  include IdentityBlockCheckable
  allow_unauthenticated_access
  before_action :require_outlet_mailing_list_cta, only: :quick_start
  rate_limit to: 5, within: 1.minute, only: %i[create quick_start], with: -> {
    redirect_to apply_path, alert: "Too many requests. Please try again later."
  }

  def new
    # Already authenticated? Skip to membership form
    if authenticated? && current_user.present?
      redirect_to membership_path
      return
    end

    @user = User.new(email_address: params[:email]&.strip&.downcase)
  end

  def quick_start
    email = params[:email]&.strip&.downcase
    source_url = params[:source_url]

    if email.blank? || !email.match?(URI::MailTo::EMAIL_REGEXP)
      respond_to do |format|
        format.turbo_stream { render :quick_start_error, locals: { error: "Please enter a valid email address." }, status: :unprocessable_entity }
        format.html { redirect_to root_path, alert: "Please enter a valid email address." }
      end
      return
    end

    existing_user = User.find_by_email_or_canonical(email)

    if existing_user
      handle_existing_user_quick_start(existing_user)
    else
      handle_new_user_quick_start(email, source_url)
    end
  end

  def create
    email = email_param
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

    existing_user = User.find_by_email_or_canonical(email)

    if existing_user
      # Send magic link to resume — don't reveal account exists
      token = existing_user.generate_token_for(:magic_link)
      MagicLinkMailer.login_link(existing_user, token, redirect_to: "/membership").deliver_later
      # Update name if blank
      existing_user.update(name: name) if existing_user.name.blank?
    else
      # Create new user (no password)
      user = User.new(email_address: email, name: name, accepted_tos_at: Time.current)
      if params[:name_flagged] == "1"
        user.name_flagged = true
        user.name_flag_reason = "confirmed_by_user"
        user.name_flagged_at = Time.current
      end
      if user.save
        user.update!(signup_metadata: build_signup_metadata(source: "direct", channel: "apply", extra: { action_group_id: params[:action_group] }.compact))
        # Check identity blocks before proceeding
        if identity_block_enforced?(user)
          redirect_to magic_link_sent_path
          return
        end
        # Create draft membership
        user.create_membership!(status: "draft", membership_version: Membership.current_version)
        token = user.generate_token_for(:magic_link)
        MagicLinkMailer.login_link(user, token, redirect_to: "/membership").deliver_later
      else
        @user = user
        render :new, status: :unprocessable_entity
        return
      end
    end

    redirect_to magic_link_sent_path
  end

  private

  # Outlets that don't ship the mailing-list popup must also refuse the
  # POST it would have submitted — otherwise a scraped form on a new
  # outlet still drops emails into GL's signup pipeline.
  def require_outlet_mailing_list_cta
    head :not_found unless Current.outlet&.mailing_list_cta
  end

  def handle_existing_user_quick_start(user)
    save_referral_for_existing_user(user)

    token = user.generate_token_for(:magic_link)
    MagicLinkMailer.login_link(user, token, redirect_to: "/membership?src=article-relogin").deliver_later

    respond_to do |format|
      format.turbo_stream { render :quick_start_existing }
      format.html { redirect_to magic_link_sent_path }
    end
  end

  def handle_new_user_quick_start(email, source_url)
    user = User.new(email_address: email)
    if user.save
      user.update!(signup_metadata: build_signup_metadata(source: "article", channel: "email_grabber", extra: { source_url: source_url }.compact))
      # Check identity blocks before proceeding
      if identity_block_enforced?(user)
        respond_to do |format|
          format.turbo_stream { render :quick_start_new }
          format.html { redirect_to magic_link_sent_path }
        end
        return
      end
      user.create_membership!(status: "draft", referral_source: build_referral_source(source_url), membership_version: Membership.current_version)
      token = user.generate_token_for(:magic_link)
      MagicLinkMailer.login_link(user, token, redirect_to: "/membership?src=article").deliver_later

      respond_to do |format|
        format.turbo_stream { render :quick_start_new }
        format.html { redirect_to magic_link_sent_path }
      end
    else
      respond_to do |format|
        format.turbo_stream { render :quick_start_error, locals: { error: user.errors.full_messages.first }, status: :unprocessable_entity }
        format.html { redirect_to root_path, alert: user.errors.full_messages.first }
      end
    end
  rescue ActiveRecord::RecordNotUnique
    handle_existing_user_quick_start(User.find_by!(email_address: email))
  end

  def save_referral_for_existing_user(user)
    referral = build_referral_source(params[:source_url])
    return if referral.blank?

    if user.membership
      user.membership.update(referral_source: referral) if user.membership.referral_source.blank?
    else
      user.create_membership!(status: "draft", referral_source: referral, membership_version: Membership.current_version)
    end
  end

  def build_referral_source(source_url)
    data = {}
    data[:article] = source_url if source_url.present?
    data[:external] = session[:external_referrer] if session[:external_referrer].present?
    data.any? ? data.to_json : nil
  end
end
