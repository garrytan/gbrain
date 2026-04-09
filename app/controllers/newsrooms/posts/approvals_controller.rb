module Newsrooms
  module Posts
    class ApprovalsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]
      before_action :set_post
      after_action :bust_nav_cache, only: [:create, :destroy]

      def show
        # Success confirmation after publishing
        @is_scheduled = params[:scheduled].present?
        @publish_time = if @is_scheduled
          Time.zone.parse(params[:scheduled])
        elsif params[:published].present?
          Time.zone.parse(params[:published])
        else
          @post.published_at || Time.current
        end
      end

      def new
        # Confirmation page before publishing
      end

      def edit
        # Confirmation page before unpublishing
      end

      def create
        # If publish_mode is "now" or not set, publish immediately
        # If publish_mode is "schedule", use the provided datetime
        is_scheduled = params[:publish_mode] == "schedule" && params[:published_at].present?

        if is_scheduled
          schedule_time = begin
            Time.zone.parse(params[:published_at])
          rescue ArgumentError
            nil
          end
          unless schedule_time&.future?
            return redirect_to new_newsrooms_post_approval_path(@newsroom, @post), alert: "Invalid or past scheduled time"
          end
          @post.update!(
            status: "scheduled",
            publish_at: schedule_time,
            approved_at: Time.current,
            approved_by: current_user
          )
          redirect_to newsrooms_post_approval_path(@newsroom, @post, scheduled: schedule_time.iso8601), status: :see_other
        else
          publish_time = Time.current
          @post.update!(
            status: "published",
            published_at: publish_time,
            approved_at: Time.current,
            approved_by: current_user
          )
          redirect_to newsrooms_post_approval_path(@newsroom, @post, published: publish_time.iso8601), status: :see_other
        end
      end

      def destroy
        @post.update!(
          status: "draft",
          published_at: nil,
          publish_at: nil,
          approved_at: nil,
          approved_by: nil
        )

        respond_to do |format|
          format.turbo_stream
          format.html { redirect_back fallback_location: edit_newsrooms_post_path(@newsroom, @post), notice: "Post unpublished", status: :see_other }
        end
      end
    end
  end
end
