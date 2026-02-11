class Admin::FeatureFlagsController < Admin::BaseController
  def index
    @feature_flags = FeatureFlag.order(:key)
  end

  def update
    @feature_flag = FeatureFlag.find(params[:id])
    @feature_flag.update!(feature_flag_params)
    redirect_to admin_feature_flags_path, notice: "#{@feature_flag.key} #{@feature_flag.enabled? ? 'enabled' : 'disabled'}."
  end

  private

  def feature_flag_params
    params.require(:feature_flag).permit(:enabled)
  end
end
