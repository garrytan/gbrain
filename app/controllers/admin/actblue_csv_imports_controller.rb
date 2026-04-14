class Admin::ActblueCsvImportsController < Admin::BaseController
  def create
    @event = Event.find(params[:event_id])

    unless params[:csv_file].present?
      redirect_to admin_event_path(@event), alert: "Please select a CSV file."
      return
    end

    csv_content = params[:csv_file].read
    service = ActblueCsvImportService.new(event: @event)
    result = service.import(csv_content)

    notice = "CSV import complete: #{result.matched} payments matched out of #{result.processed} rows."
    notice += " #{result.skipped} skipped (no receipt ID)." if result.skipped > 0
    notice += " #{result.errors.size} unmatched." if result.errors.any?

    redirect_to admin_event_path(@event), notice: notice
  end
end
