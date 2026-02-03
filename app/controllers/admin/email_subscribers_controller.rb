module Admin
  class EmailSubscribersController < Admin::BaseController
    def index
      @email_subscribers = EmailSubscriber.recent
    end

    def destroy
      @email_subscriber = EmailSubscriber.find(params[:id])
      @email_subscriber.destroy
      redirect_to admin_email_subscribers_path, notice: "Subscriber removed."
    end

    def export
      @email_subscribers = EmailSubscriber.recent

      respond_to do |format|
        format.csv do
          headers["Content-Disposition"] = "attachment; filename=email_subscribers_#{Date.current}.csv"
          headers["Content-Type"] = "text/csv"
        end
      end
    end
  end
end
