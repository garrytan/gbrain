# frozen_string_literal: true

class Dev::OutletsController < ApplicationController
  before_action { raise "Dev only" unless DevToolbarHelper.enabled? }
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  def update
    session[:dev_outlet] = params[:outlet]
    # Also switch admin newsroom to match — outlet and newsroom stay in sync
    outlet = Outlets::Hosted.for_host(params[:outlet])
    newsroom = Newsroom.find_by(outlet_module: outlet.outlet_key)
    admin_session = AdminSession.new(user: current_user, session: session)
    admin_session.switch_newsroom(newsroom) if newsroom
    redirect_back fallback_location: root_path
  end
end
