# Receives browser fingerprint data from the device_fingerprint Stimulus controller.
# Runs on every page load, but only POSTs when fingerprint changes.
class DeviceFingerprintsController < ApplicationController
  allow_unauthenticated_access

  def create
    device_id = cookies.signed[CookieNames.device_id]
    return head :bad_request if device_id.blank?

    components = fingerprint_params[:components]&.to_h || {}
    # Add User-Agent server-side (always available, even when JS fails)
    components["user_agent"] = request.user_agent if request.user_agent.present?
    # Cap component size to prevent abuse
    return head :bad_request if components.to_json.bytesize > 4096

    fp = DeviceFingerprint.record!(device_id: device_id, components: components)

    # If fingerprint merged into an existing record, update cookie to canonical device_id
    if fp.device_id != device_id
      cookies.signed.permanent[CookieNames.device_id] = {
        value: fp.device_id, httponly: true, same_site: :lax
      }
    end

    # Record sighting if user is logged in
    if Current.session&.user
      DeviceFingerprint.record_sighting!(
        device_id: fp.device_id,
        user: Current.session.user,
        ip: real_client_ip
      )
    end

    head :no_content
  end

  private

  def fingerprint_params
    params.permit(components: {})
  end
end
