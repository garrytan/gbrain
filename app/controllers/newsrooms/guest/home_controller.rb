# frozen_string_literal: true

class Newsrooms::Guest::HomeController < ApplicationController
  layout "newsrooms_base"

  before_action :require_authentication

  def show
    @memberships = current_user.newsroom_memberships.includes(:newsroom)
  end

  private

  def require_authentication
    return if current_user

    redirect_to new_session_path, notice: "Please sign in"
  end
end
