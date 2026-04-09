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
    # Nested routes (posts/:post_id/things/:id) put the post slug in :post_id
    # and the nested resource id in :id, so :post_id wins. Top-level routes
    # (posts/:id) only set :id, so we fall back to it.
    post_param = params[:post_id].presence || params[:id]
    raise ActiveRecord::RecordNotFound, "Post not found" unless post_param

    @post = Post.find_by_slug_or_permaslug(post_param)
    @post ||= Post.find_by(id: post_param) if post_param.match?(/\A\d+\z/)
    raise ActiveRecord::RecordNotFound, "Post not found" unless @post
    raise ActiveRecord::RecordNotFound, "Post not found" unless posts_scope.exists?(id: @post.id)
  end
end
