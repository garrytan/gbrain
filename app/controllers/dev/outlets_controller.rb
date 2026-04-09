# frozen_string_literal: true

class Dev::OutletsController < ApplicationController
  before_action { raise "Dev only" unless DevToolbarHelper.enabled? }
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  def update
    # Outlet is derived from hostname per-request. This dev tool lets us override
    # that in development. Current.newsroom is re-derived from the outlet on the
    # next request (see ApplicationController#set_current_outlet), so no cookie
    # sync is needed.
    session[:dev_outlet] = params[:outlet]
    redirect_back fallback_location: root_path
  end
end
