# frozen_string_literal: true

class Newsrooms::Guest::InvitationsController < ApplicationController
  layout "newsrooms_base"

  before_action :set_invitation
  before_action :require_authentication

  def show
    if @invitation.accepted?
      redirect_to newsrooms_root_path(@invitation.newsroom), notice: "This invitation has already been accepted"
    elsif @invitation.expired?
      render :expired
    end
  end

  def update
    if @invitation.accept!(current_user)
      redirect_to newsrooms_root_path(@invitation.newsroom), notice: "Welcome to #{@invitation.newsroom.name}!"
    else
      redirect_to newsrooms_guest_invitation_path(@newsroom, @invitation.token), alert: "Could not accept invitation"
    end
  end

  private

  def set_invitation
    @invitation = NewsroomInvitation.find_by!(token: params[:id])
    @newsroom = @invitation.newsroom
  rescue ActiveRecord::RecordNotFound
    redirect_to root_path, alert: "Invitation not found"
  end

  def require_authentication
    return if current_user
    return unless @invitation

    session[:return_to] = newsrooms_guest_invitation_path(@newsroom, @invitation.token)
    redirect_to new_session_path, notice: "Please sign in to accept this invitation"
  end
end
