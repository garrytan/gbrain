class Newsrooms::BaseController < Admin::BaseController
  layout "newsrooms"

  # Authorization MUST be checked against the URL-derived newsroom, not the
  # hostname-derived one set by ApplicationController#set_current_outlet.
  # Otherwise an editor of newsroom A could reach posts in newsroom B by
  # visiting /newsrooms/B/... — auth would pass against A (the hostname),
  # while data scoping (set_post) would run against B (the URL).
  #
  # We skip the inherited :enforce_permits, then re-add it AFTER
  # :set_newsroom_from_slug overwrites Current.newsroom from the URL slug.
  # See cross-newsroom isolation tests in versions_controller_test.rb /
  # bookmarks_controller_test.rb.
  skip_before_action :enforce_permits
  before_action :set_newsroom_from_slug
  before_action :enforce_permits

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

    # Scoped lookup: `posts_scope.find_by_slug_or_permaslug` returns nil for
    # posts in another newsroom (or another author's post when the current
    # member is in author role) — same access semantics as before, but
    # enforced at the query layer instead of post-hoc.
    @post = posts_scope.find_by_slug_or_permaslug(post_param)
    raise ActiveRecord::RecordNotFound, "Post not found" unless @post
  end
end
