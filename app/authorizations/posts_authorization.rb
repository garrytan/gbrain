# frozen_string_literal: true

class PostsAuthorization < BaseAuthorization
  def enabled? = feature_enabled?(:posts)
  def index?   = role_at_least?(:contributor)
  def show?    = role_at_least?(:contributor)
  def create?  = role_at_least?(:author)
  def update?  = role_at_least?(:editor)
  def destroy? = role_at_least?(:owner)

  def scope
    Post.where(newsroom: newsroom)
  end
end
