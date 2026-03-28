module Newsrooms
  module Posts
    class BulkReingestsController < Newsrooms::BaseController
      permit roles: [:admin]
      after_action :bust_nav_cache

      def create
        stuck_statuses = Post::STUCK_GENERATION_STATUSES + %w[failed]
        stuck_posts = posts_scope.where(generation_status: stuck_statuses).where.not(content_bundle_id: nil)
        count = 0

        stuck_posts.find_each do |post|
          next unless post.can_regenerate?

          post.update!(
            generation_status: :reingesting,
            status: :draft,
            async_job_type: "reingesting",
            async_job_started_at: Time.current,
            display_date: Time.current
          )
          PostReingestJob.perform_later(post.id, thinking_mode: PostReingestJob.thinking_mode_for(post))
          count += 1
        end

        redirect_to generating_failed_newsrooms_posts_path, notice: "Queued #{count} stuck/failed posts for reingest"
      end
    end
  end
end
