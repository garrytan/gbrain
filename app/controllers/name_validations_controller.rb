class NameValidationsController < ApplicationController
  allow_unauthenticated_access
  rate_limit to: 10, within: 1.minute, only: :create, with: -> {
    render json: { valid: true }, status: :too_many_requests
  }

  def create
    unless FeatureFlag.enabled?(:real_name_gate)
      return render json: { valid: true }
    end

    result = NameValidationService.validate(params[:name])
    render json: result
  end
end
