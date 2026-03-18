# frozen_string_literal: true

# Provides authorization error handling for controllers.
#
# Controllers use Gatekeeper policies directly:
#
#   policy = PostsPolicy.new(user: current_user, newsroom: Current.newsroom)
#   policy.manage.authorized? or raise Gatekeeper::NotAuthorizedError
#   @posts = policy.read.scope
#
# Or via User#can sugar:
#
#   current_user.can.edit! @post
#
module Authorizable
  extend ActiveSupport::Concern

  included do
    rescue_from Gatekeeper::NotAuthorizedError, with: :deny_access
  end

  private

  def deny_access
    redirect_to root_path, alert: "You are not authorized to access this page."
  end
end
