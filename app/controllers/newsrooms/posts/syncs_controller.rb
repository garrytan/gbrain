module Newsrooms
  module Posts
    class SyncsController < Newsrooms::BaseController
      permit roles: [:editor, :admin]

      def create
        if params[:user_id].present?
          sync_x_account
        else
          sync_garry
        end
      end

      private

      def sync_garry
        garry = XAccount.garry_account
        if garry
          XIngestionJob.perform_later(garry.id)
          respond_to do |format|
            format.turbo_stream
            format.html { redirect_back fallback_location: pending_newsrooms_posts_path, notice: "Sync started for @garrytan" }
          end
        else
          respond_to do |format|
            format.turbo_stream { render turbo_stream: turbo_stream.update("sync-garry-container", html: '<span class="text-red-600 text-sm">Garry\'s X account not found</span>') }
            format.html { redirect_back fallback_location: pending_newsrooms_posts_path, alert: "Garry's X account not found" }
          end
        end
      end

      def sync_x_account
        user = User.find(params[:user_id])
        accounts = user.x_accounts.active
        if accounts.any?
          accounts.each { |xa| XIngestionJob.perform_later(xa.id) }
          redirect_back fallback_location: pending_newsrooms_posts_path, notice: "Sync started for #{user.display_name}"
        else
          redirect_back fallback_location: pending_newsrooms_posts_path, alert: "No active X accounts for #{user.display_name}"
        end
      rescue ActiveRecord::RecordNotFound
        redirect_back fallback_location: pending_newsrooms_posts_path, alert: "User not found"
      end
    end
  end
end
