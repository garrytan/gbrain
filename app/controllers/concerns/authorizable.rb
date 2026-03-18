# frozen_string_literal: true

# Provides authorization via Gatekeeper policies.
#
#   policy(Post).manage.authorize!
#   @posts = policy(Post).read.scope
#
module Authorizable
  extend ActiveSupport::Concern

  included do
    rescue_from Gatekeeper::NotAuthorizedError, with: :deny_access
  end

  private

  def policy(model_or_record)
    Gatekeeper.policy_for(model_or_record).new(user: current_user, newsroom: Current.newsroom)
  end

  def deny_access
    redirect_to root_path, alert: "You are not authorized to access this page."
  end
end
