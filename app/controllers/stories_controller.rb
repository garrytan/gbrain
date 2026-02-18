class StoriesController < ApplicationController
  allow_unauthenticated_access

  def show
    @story = Story.published.find(params[:id])
    @posts = @story.posts.published
      .includes(:featured_content_media)
      .newest_first
  end
end
