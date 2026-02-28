class Dev::SessionsController < ApplicationController
  before_action { raise "Dev only" unless Rails.env.development? || ENV["DEV_TOOLBAR"].present? }
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  def create
    user = case params[:role]
    when "admin"
      User.find_by(email_address: "garry@garryslist.org")
    when "approved"
      # Membership statuses are plain strings: draft/applied/approved/active/expired/rejected
      # "member?" = active? || approved?
      User.joins(:membership)
          .where(memberships: { status: %w[approved active] })
          .where(admin: false).first
    when "unapproved"
      User.joins(:membership)
          .where(memberships: { status: "applied" }).first || create_unapproved_user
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

  private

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
