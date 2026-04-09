# frozen_string_literal: true

# Public controller for accepting newsroom invitations.
#
# Flow: Click link → sign in or register → show accept/decline page → accept → redirect to newsroom
#
class InvitationAcceptancesController < ApplicationController
  before_action :set_invitation
  before_action :require_authentication, only: [:show, :create]

  def show
    if @invitation.accepted?
      redirect_to newsrooms_root_path(@invitation.newsroom), notice: "This invitation has already been accepted"
    elsif @invitation.expired?
      render :expired
    end
    # Otherwise renders show.html.erb with accept/decline form
  end

  def create
    if @invitation.accept!(current_user)
      redirect_to newsrooms_root_path(@invitation.newsroom), notice: "Welcome to #{@invitation.newsroom.name}!"
    else
      redirect_to accept_invitation_path(token: @invitation.token), alert: "Could not accept invitation"
    end
  end

  private

  def set_invitation
    @invitation = NewsroomInvitation.find_by!(token: params[:token])
  end

  def require_authentication
    return if current_user

    # Store the invitation URL to redirect back after login
    session[:return_to] = accept_invitation_path(token: params[:token])
    redirect_to new_session_path, notice: "Please sign in to accept this invitation"
  end
end
