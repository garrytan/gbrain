# Shared logic for saving elected official self-identification from form params.
# Used by MembershipsController and EventRsvpsController.
module ElectedOfficialSaveable
  private

  # Save elected official self-identification to user.
  # Server-side guard: if checkbox checked but description blank, silently set to false.
  def save_elected_official(user, params)
    if params[:elected_official] == "1"
      desc = params[:elected_official_description].to_s.strip
      if desc.present?
        user.update!(elected_official: true, elected_official_description: desc)
      else
        user.update!(elected_official: false, elected_official_description: nil)
      end
    elsif params.key?(:elected_official)
      user.update!(elected_official: false, elected_official_description: nil)
    end
  end
end
