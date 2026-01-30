class WaitlistEntriesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  def create
    @waitlist_entry = WaitlistEntry.new(email: params[:email])

    if @waitlist_entry.save
      redirect_to root_path, notice: "You're on the list! We'll notify you when we launch."
    else
      redirect_to root_path, alert: @waitlist_entry.errors.full_messages.first
    end
  end
end
