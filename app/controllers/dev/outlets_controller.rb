# frozen_string_literal: true

class Dev::OutletsController < ApplicationController
  before_action :enforce_dev_only
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  def update
    # Outlet is derived from hostname per-request. This dev tool lets us override
    # that in development. Current.newsroom is re-derived from the outlet on the
    # next request (see ApplicationController#set_current_outlet), so no cookie
    # sync is needed.
    session[:dev_outlet] = params[:outlet]
    redirect_back fallback_location: root_path
  end

  private

  # Same gate-shape as Dev::SessionsController — `request.local?` is the
  # second physical wall on top of the routes-level env check.
  def enforce_dev_only
    return if DevToolbarHelper.enabled? && request.local?
    head :not_found
  end
end
