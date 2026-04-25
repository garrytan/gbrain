class InviteCodesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  def create
    if grant_invite_access(params[:code])
      redirect_to root_path, notice: "Welcome to Garry's List!"
    else
      redirect_to root_path, alert: "Invalid invite code."
    end
  end

  def destroy
    cookies.delete(:invited)
    redirect_to root_path, notice: "Invite code forgotten."
  end
end
