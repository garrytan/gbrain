# frozen_string_literal: true

class PostsPolicy < NewsroomPolicy
  def scope = Post.where(newsroom:)
end
