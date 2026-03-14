class Admin::DuplicatesController < Admin::BaseController
  def index
    @signal = params[:signal]&.to_sym if params[:signal].present? && DuplicateUserFinderService::SIGNALS.include?(params[:signal].to_sym)
    @groups = DuplicateUserFinderService.find_all(signal: @signal)
  end
end
