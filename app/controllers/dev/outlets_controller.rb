# frozen_string_literal: true

class Dev::OutletsController < ApplicationController
  before_action { raise "Dev only" unless DevToolbarHelper.enabled? }
  allow_unauthenticated_access
  skip_before_action :require_invite_or_login

  def update
    session[:dev_outlet] = params[:outlet]
    redirect_back fallback_location: root_path
  end
end
