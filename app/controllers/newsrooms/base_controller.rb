class Newsrooms::BaseController < Admin::BaseController
  layout "newsrooms"
  before_action :set_newsroom_from_slug

  private

  def set_newsroom_from_slug
    @newsroom = Newsroom.find_by!(slug: params[:newsroom_slug])
    Current.newsroom = @newsroom
  end

  def posts_scope
    scope = Post.where(newsroom: Current.newsroom)
    scope = scope.where(author: current_user) if current_newsroom_membership&.author?
    scope
  end

  def set_post
    post_param = params[:id].presence || params[:post_id]
    raise ActiveRecord::RecordNotFound, "Post not found" unless post_param

    @post = Post.find_by_slug_or_permaslug(post_param)
    @post ||= Post.find_by(id: post_param) if post_param.match?(/\A\d+\z/)
    raise ActiveRecord::RecordNotFound, "Post not found" unless @post
    raise ActiveRecord::RecordNotFound, "Post not found" unless posts_scope.exists?(id: @post.id)
  end
end
