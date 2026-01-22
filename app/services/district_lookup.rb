class DistrictLookup
  # SF ZIP to Supervisor District mapping
  SF_ZIP_TO_SUPERVISOR = {
    "94102" => 6, "94103" => 6, "94104" => 3, "94105" => 6,
    "94107" => 10, "94108" => 3, "94109" => 2, "94110" => 9,
    "94111" => 3, "94112" => 11, "94114" => 8, "94115" => 2,
    "94116" => 4, "94117" => 5, "94118" => 1, "94121" => 1,
    "94122" => 4, "94123" => 2, "94124" => 10, "94127" => 7,
    "94129" => 2, "94130" => 10, "94131" => 8, "94132" => 7,
    "94133" => 3, "94134" => 11, "94158" => 10
  }.freeze

  # SF ZIPs for identification
  SF_ZIPS = SF_ZIP_TO_SUPERVISOR.keys.freeze

  def initialize(zip_code)
    @zip_code = zip_code.to_s.strip[0..4] # First 5 digits
  end

  def sf?
    SF_ZIPS.include?(@zip_code)
  end

  def supervisor_district
    SF_ZIP_TO_SUPERVISOR[@zip_code]
  end

  def california?
    # CA ZIPs range from 90000-96199
    zip_num = @zip_code.to_i
    zip_num >= 90000 && zip_num <= 96199
  end

  def districts
    result = {}

    if sf?
      result[:sf_supervisor] = supervisor_district
      result[:city] = "San Francisco"
    end

    if california?
      result[:state] = "California"
      # Could add state assembly/senate districts here with API lookup
    end

    result
  end

  def context_for_chat
    parts = []

    if sf?
      parts << "Lives in San Francisco, Supervisor District #{supervisor_district}"
    elsif california?
      parts << "Lives in California (ZIP: #{@zip_code})"
    else
      parts << "Lives outside California (ZIP: #{@zip_code})"
    end

    parts.join(". ")
  end

  def self.for_user(user)
    new(user.zip_code) if user.zip_code.present?
  end
end
