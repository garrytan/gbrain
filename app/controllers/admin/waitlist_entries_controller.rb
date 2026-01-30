module Admin
  class WaitlistEntriesController < Admin::BaseController
    def index
      @waitlist_entries = WaitlistEntry.recent.page(params[:page]).per(50)
    end

    def destroy
      @waitlist_entry = WaitlistEntry.find(params[:id])
      @waitlist_entry.destroy
      redirect_to admin_waitlist_entries_path, notice: "Entry removed from waitlist."
    end

    def export
      @waitlist_entries = WaitlistEntry.recent

      respond_to do |format|
        format.csv do
          headers["Content-Disposition"] = "attachment; filename=waitlist_#{Date.current}.csv"
          headers["Content-Type"] = "text/csv"
        end
      end
    end
  end
end
