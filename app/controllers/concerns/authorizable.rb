# frozen_string_literal: true

# Provides `authorize` for controllers.
#
#   auth = authorize(PostsAuthorization)        # just build it
#   auth = authorize(PostsAuthorization, :create?) # build + check action
#   @posts = auth.scope.order(created_at: :desc)
#
module Authorizable
  extend ActiveSupport::Concern

  class NotAuthorizedError < StandardError; end

  included do
    rescue_from NotAuthorizedError, with: :deny_access
  end

  private

  def authorize(klass, action = nil)
    auth = klass.new(Current.user, Current.newsroom)
    raise NotAuthorizedError if action && !auth.public_send(action)
    auth
  end

  def deny_access
    redirect_to root_path, alert: "You are not authorized to access this page."
  end
end
