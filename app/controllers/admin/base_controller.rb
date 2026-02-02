class Admin::BaseController < ApplicationController
  before_action :require_admin
  before_action :set_nav_counts
  layout "admin"

  private

  def set_nav_counts
    @pending_count = Post.pending_review.count
    @generating_failed_count = Post.generating_or_failed.count
  end
end
