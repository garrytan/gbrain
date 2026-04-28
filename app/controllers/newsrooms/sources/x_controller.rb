# frozen_string_literal: true

module Newsrooms
  module Sources
    class XController < Newsrooms::BaseController
      permit roles: [:admin]

      def index
        @newsroom_x_accounts = @newsroom.newsroom_x_accounts
          .includes(x_account: :newsrooms)
          .joins(:x_account)
          .order("x_accounts.username ASC")
          .load
        @new_account = NewsroomXAccount.new
      end

      def create
        username = params.require(:newsroom_x_account).permit(:username)[:username].to_s.strip.delete_prefix("@")

        if username.blank?
          redirect_to new_newsrooms_sources_x_path(@newsroom),
            alert: "Enter an X username."
          return
        end

        x_account = XAccount.find_or_create_by!(username: username) do |xa|
          xa.active = true
        end.activate!

        NewsroomXAccount.find_or_create_by!(newsroom: @newsroom, x_account: x_account) do |j|
          j.active = true
        end.activate!

        other_count = x_account.newsrooms.where.not(id: @newsroom.id).count
        notice = if other_count > 0
          "Tracking @#{username}. Also tracked by #{pluralize(other_count, "other newsroom")} (shared pool, no extra API cost)."
        else
          "Tracking @#{username}."
        end

        redirect_to newsrooms_sources_x_index_path(@newsroom), notice: notice
      rescue ActiveRecord::RecordInvalid => e
        redirect_to new_newsrooms_sources_x_path(@newsroom),
          alert: e.record.errors.full_messages.to_sentence.presence || "Invalid X handle."
      end

      def show
        @newsroom_x_account = @newsroom.newsroom_x_accounts.find(params[:id])
        @x_account = @newsroom_x_account.x_account
        @other_newsrooms_count = @x_account.newsrooms.where.not(id: @newsroom.id).count
      end

      def new
        @new_account = NewsroomXAccount.new
      end

      def destroy
        join = @newsroom.newsroom_x_accounts.find(params[:id])
        username = join.x_account.username
        join.destroy!
        redirect_to newsrooms_sources_x_index_path(@newsroom),
          notice: "Stopped tracking @#{username}."
      end

      def posts
        @newsroom_x_account = @newsroom.newsroom_x_accounts.find(params[:id])
        @x_account = @newsroom_x_account.x_account
        post_ids = @newsroom.posts.from_x_account(@x_account.id).select("posts.id")
        posts = Post.where(id: post_ids)
          .newest_first
          .includes(:author, :channels, :page_positions, { post_notes: [:author, :bookmark_folder] }, post_authors: :user)
        @pagy, @posts = pagy(posts, limit: 20)
      end

      # Manual sync trigger from this newsroom's UI. Scoped to this newsroom
      # only — the cron and admin sync both fan out across every subscribing
      # newsroom; this one just rerun's THIS newsroom's pipeline so editors
      # can pull latest posts on demand without rerunning siblings.
      def sync
        newsroom_x_account = @newsroom.newsroom_x_accounts.find(params[:id])
        x_account = newsroom_x_account.x_account
        XIngestionJob.perform_later(x_account.id, newsroom_id: @newsroom.id)
        redirect_to newsrooms_sources_x_path(@newsroom, newsroom_x_account),
          notice: "Sync queued for @#{x_account.username}. Posts will appear as they ingest.",
          status: :see_other
      end
    end
  end
end
