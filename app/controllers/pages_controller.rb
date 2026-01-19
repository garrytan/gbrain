class PagesController < ApplicationController
  allow_unauthenticated_access

  def home
    @recent_posts = Post.published.public_posts.by_published_at.limit(3)
  end

  def join
  end
end
