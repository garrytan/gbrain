class EventWaitlistController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  # GET /waitlist/:token — add user to event waitlist, redirect to homepage with modal
  def show
    payload = EventWaitlistEntry.verify_waitlist_token(params[:token])
    unless payload
      return redirect_to root_path
    end

    user = User.find_by(id: payload[:user_id])
    event = Event.find_by(id: payload[:event_id])
    unless user && event
      return redirect_to root_path
    end

    if user.blocked?
      return redirect_to root_path
    end

    EventWaitlistEntry.find_or_create_by(event: event, user: user)
    start_new_session_for(user) unless authenticated?

    redirect_to root_path(waitlisted: 1)
  end
end
