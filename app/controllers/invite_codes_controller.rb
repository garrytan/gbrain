class InviteCodesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  def create
    gate = Current.outlet.gate
    if gate&.code.present? && ActiveSupport::SecurityUtils.secure_compare(
      params[:code].to_s.downcase.strip, gate.code.downcase.strip
    )
      cookies[Gated::COOKIE] = {
        value: "true",
        expires: 1.year.from_now,
        httponly: true,
        secure: !Rails.env.local?,
        same_site: :lax
      }
      redirect_to root_path
    else
      redirect_to root_path, alert: "Invalid code."
    end
  end

  def destroy
    cookies.delete(Gated::COOKIE)
    redirect_to root_path, notice: "Code forgotten."
  end
end
