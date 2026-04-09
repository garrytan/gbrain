# frozen_string_literal: true

module Newsrooms
  class InvitationsController < Newsrooms::BaseController
    permit roles: [:admin]

    before_action :set_invitation, only: [:show, :destroy]

    def index
      @invitations = @newsroom.newsroom_invitations
        .includes(:invited_by, :accepted_by)
        .order(created_at: :desc)
      @pending_invitations = @invitations.pending
      @accepted_invitations = @invitations.accepted
    end

    def new
      @invitation = @newsroom.newsroom_invitations.build(role: "author")
    end

    def create
      @invitation = @newsroom.newsroom_invitations.build(invitation_params)
      @invitation.invited_by = current_user

      if @invitation.save
        redirect_to newsrooms_invitation_path(@newsroom, @invitation), notice: "Invitation created"
      else
        render :new, status: :unprocessable_entity
      end
    end

    def show
      # Show the invitation link to copy
    end

    def destroy
      @invitation.destroy
      redirect_to newsrooms_invitations_path(@newsroom), notice: "Invitation revoked"
    end

    private

    def set_invitation
      @invitation = @newsroom.newsroom_invitations.find(params[:id])
    end

    def invitation_params
      params.require(:newsroom_invitation).permit(:role, :email, :expires_at)
    end
  end
end
