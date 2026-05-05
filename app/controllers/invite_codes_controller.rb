class InviteCodesController < ApplicationController
  allow_unauthenticated_access
  skip_before_action :enforce_gate

  # Cap brute-force on the shared password. Per-IP, matches the
  # tightness of #passwords#create / #sessions#create. The "weak gate"
  # framing in SharedPassword acknowledges the code is shared and
  # short, so brute-force is a real concern and the rate limit is the
  # main defense against it.
  rate_limit to: 10, within: 3.minutes, only: :create,
    with: -> { redirect_to root_path, alert: "Too many attempts. Try again later." }

  def create
    gate = Current.outlet.gate
    # Only SharedPassword-style gates accept a submitted code. AdminOnly,
    # EmailAllowlist, etc. don't expose `code` and routing here is moot.
    if gate.respond_to?(:code) && gate.code.present? && ActiveSupport::SecurityUtils.secure_compare(
      params[:code].to_s.downcase.strip, gate.code.downcase.strip
    )
      # Signed cookie carrying the gate's own code. `cookies.signed`
      # HMACs the value with secret_key_base so it can't be forged via
      # DevTools. Storing the code (not a constant like "true") binds
      # the cookie to *this* gate — rotating the source-edit code
      # invalidates every browser at once.
      cookies.signed[Gated::COOKIE] = {
        value: gate.code,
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
