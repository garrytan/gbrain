class InviteCodesController < ApplicationController
  include InviteGate
  allow_unauthenticated_access

  def create
    if grant_invite_access(params[:code])
      redirect_to root_path, notice: "Welcome to Garry's List!"
    else
      redirect_to root_path, alert: "Invalid invite code."
    end
  end
end
