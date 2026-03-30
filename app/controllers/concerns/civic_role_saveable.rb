# Shared logic for saving civic role self-identification from form params.
# Used by MembershipsController and EventRsvpsController.
#
# Handles two roles:
# - Elected official / candidate: checkbox + office (required) + jurisdiction (optional)
# - Member of press: checkbox + outlet (required) + role (optional)
#
# Server-side guard: if checkbox checked but required field blank, silently set to false.
module CivicRoleSaveable
  private

  def save_civic_roles(user, params)
    attrs = {}
    build_elected_official_attrs(params, attrs)
    build_press_member_attrs(params, attrs)
    user.update!(attrs) if attrs.any?
  end

  def build_elected_official_attrs(params, attrs)
    if params[:elected_official] == "1"
      office = params[:elected_official_office].to_s.strip
      if office.present?
        attrs[:elected_official] = true
        attrs[:elected_official_office] = office
        attrs[:elected_official_jurisdiction] = params[:elected_official_jurisdiction].to_s.strip.presence
      else
        attrs[:elected_official] = false
        attrs[:elected_official_office] = nil
        attrs[:elected_official_jurisdiction] = nil
      end
    elsif params.key?(:elected_official)
      attrs[:elected_official] = false
      attrs[:elected_official_office] = nil
      attrs[:elected_official_jurisdiction] = nil
    end
  end

  def build_press_member_attrs(params, attrs)
    if params[:member_of_press] == "1"
      outlet = params[:press_outlet].to_s.strip
      if outlet.present?
        attrs[:member_of_press] = true
        attrs[:press_outlet] = outlet
        attrs[:press_role] = params[:press_role].to_s.strip.presence
      else
        attrs[:member_of_press] = false
        attrs[:press_outlet] = nil
        attrs[:press_role] = nil
      end
    elsif params.key?(:member_of_press)
      attrs[:member_of_press] = false
      attrs[:press_outlet] = nil
      attrs[:press_role] = nil
    end
  end
end
