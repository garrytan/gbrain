class Dev::SessionsController < ApplicationController
  before_action { raise "Dev only" unless DevToolbarHelper.enabled? }
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login
  skip_before_action :set_current_outlet, only: :api_key

  def create
    user = case params[:role]
    when "admin"
      User.find_by(email_address: params[:email]) if params[:email].present?
    when "approved"
      # Membership statuses are plain strings: draft/applied/approved/active/expired/rejected
      # "member?" = active? || approved?
      User.joins(:membership)
          .where(memberships: { status: %w[approved active] })
          .where(admin: false).first
    when "unapproved"
      User.joins(:membership)
          .where(memberships: { status: "applied" }).first || create_unapproved_user
    when "one_star"
      find_or_create_one_star_user
    when "blocked"
      find_or_create_blocked_user
    end

    unless user
      redirect_back fallback_location: root_path, alert: "No #{params[:role]} user found in dev DB"
      return
    end

    terminate_session if Current.session
    start_new_session_for(user)
    redirect_back fallback_location: root_path
  end

  def destroy
    terminate_session if Current.session
    redirect_back fallback_location: root_path
  end

  # GET /dev/api_key — returns the tools API key for `bin/gl login dev`
  def api_key
    key = Rails.application.credentials.dig(:api, :tools_key)
    if key.present?
      render plain: key
    else
      render plain: "No api.tools_key in credentials. Run: bin/rails gl:generate_api_key", status: :not_found
    end
  end

  private

  def find_or_create_one_star_user
    email = "dev-one-star@example.com"
    user = User.find_by(email_address: email)
    return user if user&.engagement_tier == :negative && user&.member?

    user ||= User.create!(
      email_address: email,
      name: "Dev 1-Star User",
      password: "password",
      accepted_tos_at: Time.current
    )
    user.membership || user.create_membership!(status: "active", membership_type: "standard", activation_source: "dev_toolbar", membership_version: Membership.current_version)
    admin = User.find_by(email_address: "garry@garryslist.org")
    user.user_notes.where(rating: 1).first_or_create!(
      body: "Dev toolbar: 1-star test user for negative tier testing",
      rating: 1,
      author: admin || user
    )
    user
  end

  def find_or_create_blocked_user
    email = "dev-blocked@example.com"
    user = User.find_by(email_address: email)
    return user if user&.blocked?

    user ||= User.create!(
      email_address: email,
      name: "Dev Blocked User",
      password: "password",
      accepted_tos_at: Time.current
    )
    user.update!(blocked_at: Time.current) unless user.blocked?
    user
  end

  def create_unapproved_user
    user = User.create!(
      email_address: "dev-unapproved@example.com",
      name: "Dev Unapproved User",
      password: "password",
      accepted_tos_at: Time.current
    )
    user.create_membership!(
      status: "applied",
      membership_type: "standard",
      membership_version: Membership.current_version,
      location: "San Francisco, CA",
      civic_issues: "Housing, Transit",
      grew_up: "Dev toolbar auto-generated user for testing unapproved flows." * 3,
      civic_anger_story: "Dev toolbar auto-generated user for testing unapproved flows." * 3,
      most_broken: "Dev toolbar auto-generated user for testing unapproved flows." * 3,
      influential_leader: "Dev toolbar auto-generated user for testing unapproved flows." * 3,
      applied_at: Time.current
    )
    user
  end
end
